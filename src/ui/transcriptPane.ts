import { Notice, setIcon } from "obsidian"
import { t } from "../i18n/index.ts"
import { gapReason } from "../meeting/gap.ts"
import type { Correction } from "../asr/corrections.ts"
import type { MeetingSession } from "../meeting/session.ts"
import { namedText } from "../meeting/speakerNames.ts"
import { hasSpeakers } from "../meeting/speakers.ts"
import { formatClock, type TranscriptGap, type Utterance } from "../meeting/types.ts"
import { speakerChip } from "./speakerChip.ts"

const FOLLOW_THRESHOLD = 48
/** How long the bar under an edited line stays: the offer to remember the correction, then what that did and the way back. */
const REMEMBER_MS = 20_000

/** The line being edited: its text gives way to a text area until the edit is saved or dropped. */
interface LineEdit {
  u: Utterance
  shown: string
  said: HTMLElement
  area: HTMLTextAreaElement
}

export class TranscriptPane {
  readonly el: HTMLElement
  private readonly session: MeetingSession
  private readonly scroller: HTMLElement
  private readonly list: HTMLElement
  private readonly interimEl: HTMLElement
  private readonly emptyEl: HTMLElement
  private readonly latestButton: HTMLButtonElement
  private readonly countEl: HTMLElement
  private readonly speakerNoteEl: HTMLElement
  private readonly rows = new Map<number, HTMLElement>()
  private renderedGaps = 0
  private follow = true
  private playingRow: HTMLElement | undefined
  /** The bar under the line edited last, while it has something to say. */
  private remember: { u: Utterance; el: HTMLElement } | undefined
  private rememberTimer: number | undefined
  private edit: LineEdit | undefined
  /** The list has to be drawn again, once the edit under way is over. */
  private redrawDue = false
  onSeek: ((ms: number) => void) | undefined
  /** A speaker's label was clicked, or the button that names them all (without a line). */
  onSpeakers: ((u?: Utterance) => void) | undefined

  constructor(parent: HTMLElement, session: MeetingSession, actions: HTMLElement) {
    this.session = session
    this.el = parent.createDiv({ cls: "ml-pane ml-pane-transcript" })
    const head = this.el.createDiv({ cls: "ml-pane-head" })
    const title = head.createDiv({ cls: "ml-pane-title" })
    title.createSpan({ text: t("transcript.title") })
    this.countEl = title.createSpan({ cls: "ml-count" })
    head.appendChild(actions)

    this.speakerNoteEl = this.el.createDiv({ cls: "ml-speaker-note" })
    this.speakerNoteEl.createSpan({ text: t("speaker.note") })
    this.speakerNoteEl.createEl("button", { cls: "ml-link", text: t("speaker.nameThem") }).addEventListener("click", () => this.onSpeakers?.())
    this.scroller = this.el.createDiv({ cls: "ml-scroll" })
    this.emptyEl = this.scroller.createDiv({ cls: "ml-empty" })
    this.list = this.scroller.createDiv({ cls: "ml-lines" })
    this.interimEl = this.scroller.createDiv({ cls: "ml-line is-interim" })
    this.latestButton = this.el.createEl("button", { cls: "ml-latest", text: t("transcript.latest") })
    setIcon(this.latestButton.createSpan({ cls: "ml-latest-icon" }), "arrow-down")

    this.scroller.addEventListener("scroll", () => {
      const s = this.scroller
      this.follow = s.scrollHeight - s.scrollTop - s.clientHeight < FOLLOW_THRESHOLD
      this.latestButton.toggleClass("is-visible", !this.follow)
    })
    this.latestButton.addEventListener("click", () => this.scrollToEnd(true))
    this.list.addEventListener("click", (event) => {
      const target = event.target as HTMLElement
      const ts = target.closest<HTMLElement>(".ml-ts")
      if (ts?.dataset.ms) this.onSeek?.(Number(ts.dataset.ms))
      else if (target.closest(".ml-spk")) this.onSpeakers?.(this.session.utterances.find((x) => String(x.startMs) === target.closest<HTMLElement>(".ml-line")?.dataset.ms))
      else if (target.closest(".ml-text") && !target.closest("textarea")) this.editAt(event)
    })
    this.renderAll()
  }

  // ---------------------------------------------------------------- editing

  /** A click on a line's text edits it, with the cursor where the click was. A click that ends a text selection does not. */
  private editAt(event: MouseEvent): void {
    const row = (event.target as HTMLElement).closest<HTMLElement>(".ml-line")
    const said = row?.querySelector<HTMLElement>(".ml-said")
    const u = this.session.utterances.find((x) => String(x.startMs) === row?.dataset.ms)
    if (!said || !u || !activeDocument.getSelection()?.isCollapsed) return
    const caret = activeDocument.caretPositionFromPoint?.(event.clientX, event.clientY)
    const at = caret && said.contains(caret.offsetNode) ? caret.offset : u.text.length
    this.startEdit(u, said, at)
  }

  private startEdit(u: Utterance, said: HTMLElement, at: number): void {
    if (this.session.readOnly) return void new Notice(t("session.elsewhere"))
    this.finishEdit(true)
    this.clearRemember()
    // The placeholder names the field for a screen reader; Obsidian would draw an aria-label as a tooltip over the next line.
    const area = createEl("textarea", { cls: "ml-edit", attr: { rows: "1", spellcheck: "false", placeholder: t("transcript.edit", formatClock(u.startMs)) } })
    area.value = u.text
    this.edit = { u, shown: u.text, said, area }
    this.session.editing = true
    const grow = () => {
      area.setCssProps({ height: "auto" })
      area.setCssProps({ height: `${area.scrollHeight}px` })
    }
    area.addEventListener("input", grow)
    area.addEventListener("blur", () => this.finishEdit(true))
    area.addEventListener("keydown", (event) => {
      // Enter and Escape belong to the input method while it is composing.
      if (event.isComposing || event.keyCode === 229) return
      if (event.key !== "Enter" && event.key !== "Escape") return
      event.preventDefault()
      this.finishEdit(event.key === "Enter", true)
    })
    said.replaceWith(area)
    grow()
    area.focus({ preventScroll: true })
    area.setSelectionRange(at, at)
  }

  /**
   * Ends the edit under way, keeping what was typed when `save`. With `byKey` the next Enter lands on the offer to remember the
   * correction; after a click elsewhere the focus stays where the user put it.
   */
  finishEdit(save: boolean, byKey = false): void {
    const edit = this.edit
    if (!edit) return
    // Cleared first: taking the text area out of the page blurs it, which comes back here.
    this.edit = undefined
    this.session.editing = false
    const pairs = save && !this.session.readOnly ? this.session.editUtterance(edit.u, edit.area.value, edit.shown) : []
    edit.said.setText(edit.u.text)
    edit.area.replaceWith(edit.said)
    if (this.redrawDue) this.renderAll()
    else this.updateMeta()
    if (pairs.length) this.offerRemember(edit.u, pairs, byKey)
  }

  private clearRemember(): void {
    if (this.rememberTimer) window.clearTimeout(this.rememberTimer)
    this.rememberTimer = undefined
    this.remember?.el.remove()
    this.remember = undefined
  }

  private showRemember(u: Utterance, text: string, label: string, hint: string | undefined, action: () => void): HTMLButtonElement {
    this.clearRemember()
    const el = createDiv({ cls: "ml-remember", attr: { role: "status" } })
    this.remember = { u, el }
    el.createSpan({ cls: "ml-remember-text", text })
    const button = el.createEl("button", { cls: "ml-link", text: label, attr: hint ? { title: hint } : {} })
    button.addEventListener("click", action)
    const close = el.createEl("button", { cls: "ml-icon-btn", attr: { "aria-label": t("card.alert.dismiss") } })
    setIcon(close, "x")
    close.addEventListener("click", () => this.clearRemember())
    this.rows.get(Math.round(u.startMs))?.after(el)
    this.rememberTimer = window.setTimeout(() => this.clearRemember(), REMEMBER_MS)
    this.stickToEnd(this.follow)
    el.scrollIntoView({ block: "nearest" })
    return button
  }

  private offerRemember(u: Utterance, pairs: Correction[], focus: boolean): void {
    const words = pairs.map((p) => `${p.from} → ${p.to}`).join(t("transcript.remember.and"))
    const button = this.showRemember(u, words, t("transcript.remember"), t("transcript.remember.hint"), () => {
      const done = this.session.rememberCorrections(pairs)
      const note = done.recognizer === "now" ? t("transcript.remembered.now") : done.recognizer === "next" ? t("transcript.remembered.next") : ""
      this.showRemember(u, t("transcript.remembered", words, done.changed) + note, t("transcript.remember.undo"), undefined, () => {
        done.undo()
        this.clearRemember()
      })
    })
    if (focus) button.focus({ preventScroll: true })
  }

  /** Saves the edit under way and stops the timer, before the card goes away. */
  destroy(): void {
    this.finishEdit(true)
    this.clearRemember()
  }

  // ---------------------------------------------------------------- lines

  /** Shows the sentences' present text in the rows already there, so neither the scroll position nor an edit under way is lost. */
  refreshTexts(): void {
    for (const u of this.session.utterances) {
      const said = this.rows.get(Math.round(u.startMs))?.querySelector<HTMLElement>(".ml-said")
      if (said && said.textContent !== u.text) said.setText(u.text)
    }
    this.updateMeta()
    this.stickToEnd(this.follow)
  }

  /** Words the labels in the rows already there anew, after a speaker was named. */
  refreshSpeakers(): void {
    for (const u of this.session.utterances) {
      const chip = this.rows.get(Math.round(u.startMs))?.querySelector<HTMLElement>(".ml-spk")
      if (chip) chip.replaceWith(speakerChip(createDiv(), this.session, u))
    }
    this.renderInterim()
  }

  /** Follows new text to the end of the list, but never scrolls away the line being edited or the bar under the line edited last. */
  private stickToEnd(stick: boolean): void {
    if (!stick || this.edit) return
    const s = this.scroller
    const bar = this.remember?.el
    if (!bar?.isConnected || bar.offsetTop - s.offsetTop >= s.scrollHeight - s.clientHeight) this.scrollToEnd(false)
  }

  renderAll(): void {
    this.redrawDue = !!this.edit
    if (this.edit) return
    this.list.empty()
    this.rows.clear()
    this.renderedGaps = 0
    const gaps = [...this.session.meta.gaps]
    for (const u of this.session.utterances) {
      while (gaps.length && gaps[0].startMs <= u.startMs) this.renderGap(gaps.shift()!)
      this.list.appendChild(this.row(u))
    }
    for (const gap of gaps) this.renderGap(gap)
    if (this.remember) this.rows.get(Math.round(this.remember.u.startMs))?.after(this.remember.el)
    this.renderedGaps = this.session.meta.gaps.length
    this.renderInterim()
    this.updateMeta()
    this.scrollToEnd(false)
  }

  private row(u: Utterance): HTMLElement {
    const row = createDiv({ cls: "ml-line" })
    const ts = row.createEl("button", { cls: "ml-ts", text: formatClock(u.startMs), attr: { "aria-label": t("transcript.playFrom", formatClock(u.startMs)) } })
    ts.dataset.ms = String(u.startMs)
    const text = row.createDiv({ cls: "ml-text" })
    if (u.speaker) speakerChip(text, this.session, u)
    text.createSpan({ cls: "ml-said", text: u.text })
    row.dataset.ms = String(u.startMs)
    this.rows.set(Math.round(u.startMs), row)
    return row
  }

  private renderGap(gap: TranscriptGap): void {
    const el = this.list.createDiv({ cls: "ml-gap" })
    setIcon(el.createSpan({ cls: "ml-gap-icon" }), "wifi-off")
    el.createSpan({ cls: "ml-gap-range", text: `${formatClock(gap.startMs)} – ${formatClock(gap.endMs)}` })
    el.createSpan({ cls: "ml-gap-text", text: t("transcript.gap", gapReason(gap)) })
    el.addEventListener("click", () => this.onSeek?.(gap.startMs))
  }

  append(u: Utterance): void {
    const stick = this.follow
    const row = this.row(u)
    row.addClass("is-new")
    const next = [...this.list.children].find((c) => Number((c as HTMLElement).dataset.ms) > u.startMs)
    if (next) this.list.insertBefore(row, next)
    else this.list.appendChild(row)
    this.updateMeta()
    this.stickToEnd(stick)
  }

  gapsChanged(): void {
    if (this.session.meta.gaps.length !== this.renderedGaps) this.renderAll()
  }

  renderInterim(): void {
    const stick = this.follow
    const interims = this.session.interims
    this.interimEl.empty()
    this.interimEl.toggleClass("is-visible", interims.length > 0)
    if (interims.length) {
      this.interimEl.createSpan({ cls: "ml-ts is-live", text: formatClock(interims[0].startMs) })
      const text = this.interimEl.createDiv({ cls: "ml-text" })
      const body = text.createSpan()
      let speaker: string | undefined
      for (const u of interims) {
        // A chip only where the speaker changes; a run by one speaker stays one stretch of text.
        if (u.speaker && u.speaker !== speaker) speakerChip(body, this.session, u, false)
        speaker = u.speaker ?? speaker
        body.appendText(u.text)
      }
      text.createSpan({ cls: "ml-caret" })
    }
    this.updateMeta()
    this.stickToEnd(stick)
  }

  updateMeta(): void {
    const count = this.session.utterances.length
    const chars = this.session.utterances.reduce((n, u) => n + u.text.length, 0)
    this.speakerNoteEl.toggleClass("is-visible", hasSpeakers(this.session.utterances) || hasSpeakers(this.session.interims))
    this.countEl.setText(count ? t("transcript.count", count, chars.toLocaleString()) : "")
    this.emptyEl.empty()
    const hasContent = count > 0 || this.session.interims.length > 0 || this.session.meta.gaps.length > 0
    this.emptyEl.toggleClass("is-visible", !hasContent)
    if (hasContent) return
    const status = this.session.status
    const asr = this.session.asrState
    setIcon(this.emptyEl.createDiv({ cls: "ml-empty-icon" }), status === "recording" ? "audio-lines" : "captions")
    const message =
      status === "recording"
        ? asr === "live"
          ? this.session.asrAfterPause
            ? this.session.asrDetail === "recognizing"
              ? t("card.asr.recognizing")
              : t("transcript.empty.afterPause")
            : t("transcript.empty.listening")
          : asr === "disabled"
            ? t("transcript.empty.noAsr")
            : t("transcript.empty.connecting")
        : status === "paused"
          ? t("transcript.empty.paused")
          : t("transcript.empty.idle")
    this.emptyEl.createDiv({ cls: "ml-empty-text", text: message })
  }

  scrollToEnd(smooth: boolean): void {
    this.scroller.scrollTo({ top: this.scroller.scrollHeight, behavior: smooth ? "smooth" : "auto" })
    this.follow = true
    this.latestButton.removeClass("is-visible")
  }

  /** Scrolls to and flashes the line at a timeline position. */
  reveal(ms: number): void {
    const row = this.rows.get(Math.round(ms)) ?? [...this.rows.entries()].filter(([k]) => k <= ms).pop()?.[1]
    if (!row) return
    this.follow = false
    this.scroller.scrollTo({ top: row.offsetTop - this.scroller.clientHeight / 3, behavior: "smooth" })
    row.removeClass("is-flash")
    void row.offsetWidth
    row.addClass("is-flash")
  }

  /** Highlights the line under the playhead. */
  setPlaying(ms: number | undefined): void {
    let row: HTMLElement | undefined
    let best = -Infinity
    if (ms !== undefined) {
      for (const [start, el] of this.rows) {
        if (start <= ms + 200 && start > best) {
          best = start
          row = el
        }
      }
    }
    if (row === this.playingRow) return
    this.playingRow?.removeClass("is-playing")
    row?.addClass("is-playing")
    this.playingRow = row
  }

  plainText(): string {
    return this.session.utterances.map((u) => `[${formatClock(u.startMs, true)}] ${namedText(u, this.session.speakerNameOf(u), this.session.noteLang)}`).join("\n")
  }
}
