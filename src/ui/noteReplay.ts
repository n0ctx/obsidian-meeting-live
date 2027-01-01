import { Prec, StateEffect, StateField, type Extension } from "@codemirror/state"
import { Decoration, EditorView, ViewPlugin, WidgetType, showTooltip, type DecorationSet, type Tooltip, type ViewUpdate } from "@codemirror/view"
import { Notice, editorInfoField, setIcon } from "obsidian"
import { inBackground } from "../background.ts"
import { t } from "../i18n/index.ts"
import type { MeetingManager } from "../meeting/manager.ts"
import { sharedParts, statementAt, type Moment } from "../meeting/moments.ts"
import { ownText } from "../meeting/noteTimes.ts"
import type { MeetingSession } from "../meeting/session.ts"
import { formatClock, type Utterance } from "../meeting/types.ts"
import { TimelinePlayer } from "./player.ts"
import { speakerChip } from "./speakerChip.ts"

// Listening back to what a line of the user's own notes is about, without leaving the line: a small time at the end of the line the
// cursor is on, and a panel under it with the sentences said then and the recording playing from there. The line can be corrected
// while it plays. Nothing plays while a meeting records: the microphone would hear it.

interface Found {
  session: MeetingSession
  moment: Moment
  /** The words looked for. */
  text: string
}

/** How long the cursor rests before its line is looked up, so moving through a note neither flickers nor computes. */
const REST_MS = 250
/** Shared words are marked only this near the moment; further off they are coincidence. */
const MARKED_MS = 60_000
/** More of a selection than this says nothing more about where it belongs, and takes time to look up. */
const MAX_CHARS = 400
/** A meeting whose files are not there is not looked for again on every rest of the cursor. */
const MISSING_MS = 60_000

const BLOCK_ID = /^(?:`{3,}|~{3,})meeting-live[^\n]*\n\s*id\s*:\s*(m-[\w-]+)\s*$/gm

const meetingsIn = (note: string) => [...new Set([...note.matchAll(BLOCK_ID)].map((m) => m[1]))]

/** What the statement at the cursor, or the selected text, is about in the meetings of the note that are loaded. */
function lookUp(view: EditorView, manager: MeetingManager): Found | undefined {
  const note = view.state.doc.toString()
  const { from, to, head, empty } = view.state.selection.main
  const line = view.state.doc.lineAt(head)
  if (!line.text.trim()) return undefined
  const span = empty ? statementAt(line.text, head - line.from) : { from: from - line.from, to: to - line.from }
  const start = line.from + span.from
  const end = Math.min(line.from + span.to, start + MAX_CHARS)
  const found = meetingsIn(note).flatMap((id) => {
    const session = manager.loaded(id)
    const moment = session?.momentOf(note, start, end)
    return session && moment ? [{ session, moment, text: note.slice(start, end) }] : []
  })
  // Two recordings in one note: the surer of the two.
  const rank = { words: 2, typed: 1, maybe: 0 }
  return found.sort((a, b) => rank[b.moment.by] - rank[a.moment.by] || b.moment.score - a.moment.score)[0]
}

/** Whether the cursor is in the user's own text of a note with a meeting in it. */
export function canHear(view: EditorView, manager: MeetingManager): boolean {
  if (manager.active) return false
  const note = view.state.doc.toString()
  return meetingsIn(note).length > 0 && ownText(note).at(view.state.selection.main.head) !== undefined && !!view.state.doc.lineAt(view.state.selection.main.head).text.trim()
}

// ---------------------------------------------------------------- the panel

const openPanel = StateEffect.define<{ pos: number; found: Found }>()
const closePanel = StateEffect.define<null>()

function panelDom(view: EditorView, { session, moment, text }: Found, manager: MeetingManager): { dom: HTMLElement; mount(): void; destroy(): void } {
  const dom = createDiv({ cls: "ml-replay", attr: { role: "dialog", "aria-label": t("replay.label") } })
  const head = dom.createDiv({ cls: "ml-replay-head" })
  head.createSpan({ cls: "ml-replay-clock", text: formatClock(moment.atMs) })
  head.createSpan({ cls: "ml-replay-how", text: t(`replay.${moment.by}`) })
  const close = head.createEl("button", { cls: "ml-icon-btn", attr: { "aria-label": t("replay.close") } })
  setIcon(close, "x")
  const shut = () => {
    view.dispatch({ effects: closePanel.of(null) })
    view.focus()
  }
  close.addEventListener("click", shut)
  dom.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return
    event.preventDefault()
    event.stopPropagation()
    shut()
  })

  const list = dom.createDiv({ cls: "ml-replay-lines" })
  const rows: { u: Utterance; el: HTMLElement }[] = []
  let player: TimelinePlayer | undefined
  const row = (u: Utterance) => {
    const el = list.createEl("button", { cls: "ml-replay-line", attr: { "aria-label": t("transcript.playFrom", formatClock(u.startMs)) } })
    el.createSpan({ cls: "ml-replay-ts", text: formatClock(u.startMs) })
    const said = el.createSpan({ cls: "ml-replay-said" })
    if (u.speaker) speakerChip(said, session, u, false)
    let done = 0
    for (const [from, to] of moment.by === "typed" || Math.abs(u.startMs - moment.atMs) > MARKED_MS ? [] : sharedParts(text, u.text)) {
      said.appendText(u.text.slice(done, from))
      said.createEl("mark", { text: u.text.slice(from, to) })
      done = to
    }
    said.appendText(u.text.slice(done))
    el.addEventListener("click", () => void player?.play(u.startMs))
    rows.push({ u, el })
  }
  // All of them, so the talk before and after can be scrolled to.
  session.utterances.forEach(row)
  if (!rows.length) list.createDiv({ cls: "ml-replay-empty", text: t("replay.noText") })
  const showAt = (ms: number, behavior: ScrollBehavior = "smooth") => {
    const now = rows.filter((r) => r.u.startMs <= ms + 200).pop()
    for (const r of rows) r.el.toggleClass("is-playing", r === now)
    if (now) list.scrollTo({ top: now.el.offsetTop - list.offsetTop - 30, behavior })
  }

  const foot = dom.createDiv({ cls: "ml-replay-foot" })
  let gone = false
  inBackground(
    session.hasAudio(moment.atMs).then((here) => {
      if (gone) return
      if (!here) {
        foot.createSpan({ cls: "ml-replay-empty", text: t("replay.noAudio") })
        dom.addClass("is-silent")
        return
      }
      player = new TimelinePlayer(foot, session)
      let shown: number | undefined
      player.onPosition = (ms) => {
        // Gone from sight (reading view, another tab), it would play with nothing to stop it by.
        if (!dom.getClientRects().length) return player?.pause()
        const now = rows.filter((r) => r.u.startMs <= ms + 200).pop()?.u.startMs
        // Scrolls only when the next sentence begins, so the list can be read ahead meanwhile.
        if (now !== shown) showAt(ms)
        shown = now
      }
      void player.play(moment.atMs)
    }),
  )
  const starts = manager.on("active", () => manager.active && shut())
  return {
    dom,
    // The list has a height to scroll in only once it is on the page.
    mount: () => showAt(moment.atMs, "instant"),
    destroy: () => {
      gone = true
      manager.offref(starts)
      player?.destroy()
    },
  }
}

// ---------------------------------------------------------------- the time at the end of the line

class HearWidget extends WidgetType {
  private readonly found: Found
  private readonly hear: (view: EditorView) => void
  constructor(found: Found, hear: (view: EditorView) => void) {
    super()
    this.found = found
    this.hear = hear
  }
  override eq(other: HearWidget): boolean {
    return other.found.session === this.found.session && other.found.moment.atMs === this.found.moment.atMs && other.found.moment.by === this.found.moment.by
  }
  override toDOM(view: EditorView): HTMLElement {
    const clock = formatClock(this.found.moment.atMs)
    const button = createEl("button", { cls: "ml-hear", attr: { "aria-label": t("replay.at", clock), tabindex: "-1" } })
    setIcon(button.createSpan({ cls: "ml-hear-icon" }), "play")
    button.createSpan({ text: this.found.moment.by === "words" ? clock : `≈${clock}` })
    // The press must not move the cursor, which says what to look up.
    button.addEventListener("mousedown", (event) => event.preventDefault())
    button.addEventListener("click", () => this.hear(view))
    view.requestMeasure({
      read: () => button.getBoundingClientRect().right - view.scrollDOM.getBoundingClientRect().right + 8,
      write: (over) => over > 0 && button.setCssProps({ transform: `translateX(${-over}px)` }),
    })
    return button
  }
  override ignoreEvent(): boolean {
    return true
  }
}

/** The editor side of listening back, and the command that does it at the cursor. */
export function noteReplay(manager: MeetingManager): { extension: Extension; hear: (view: EditorView) => Promise<void> } {
  const missing = new Map<string, number>()
  const load = (view: EditorView) =>
    Promise.all(
      meetingsIn(view.state.doc.toString()).map(async (id) => {
        if (Date.now() - (missing.get(id) ?? -Infinity) < MISSING_MS) return
        if (!(await manager.get(id).catch(() => undefined))) missing.set(id, Date.now())
      }),
    )
  /** The editor with the panel: one plays at a time. */
  let opened: EditorView | undefined

  const hear = async (view: EditorView) => {
    if (manager.active) {
      new Notice(t("replay.notNow"))
      return
    }
    // Asked for outright, a meeting that was missing is looked for again: it may have been synced since.
    missing.clear()
    await load(view)
    // A recording may have begun meanwhile.
    if (manager.active) return
    const found = lookUp(view, manager)
    if (!found) {
      new Notice(t("replay.nothing"))
      return
    }
    // Opened again on another statement, the panel starts over.
    if (opened && opened !== view && opened.dom.isConnected) opened.dispatch({ effects: closePanel.of(null) })
    opened = view
    view.dispatch({ effects: closePanel.of(null) })
    view.dispatch({ effects: openPanel.of({ pos: view.state.selection.main.head, found }) })
  }

  const panel = StateField.define<Tooltip | null>({
    create: () => null,
    update(value, tr) {
      let next = value
      if (next && tr.docChanged) next = { ...next, pos: tr.changes.mapPos(next.pos) }
      // It belongs to its line: typing there goes on with it open, going elsewhere ends it.
      if (next && tr.selection && tr.state.doc.lineAt(next.pos).number !== tr.state.doc.lineAt(tr.state.selection.main.head).number) next = null
      for (const effect of tr.effects) {
        if (effect.is(closePanel)) next = null
        if (effect.is(openPanel)) {
          const { pos, found } = effect.value
          next = { pos, above: false, strictSide: false, create: (view) => panelDom(view, found, manager) }
        }
      }
      return next
    },
    provide: (field) => showTooltip.from(field),
  })

  const hint = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none
      private timer: number | undefined
      private readonly view: EditorView
      private readonly starts = manager.on("active", () => this.later())
      constructor(view: EditorView) {
        this.view = view
        this.later()
      }
      update(update: ViewUpdate): void {
        if (!update.docChanged && !update.selectionSet && !update.focusChanged) return
        // Kept while the cursor stays in its line, so it does not blink with every key.
        const line = (state: ViewUpdate["state"]) => state.doc.lineAt(state.selection.main.head)
        if (line(update.startState).number !== line(update.state).number) this.decorations = Decoration.none
        else this.decorations = this.decorations.map(update.changes)
        this.later()
      }
      private later(): void {
        window.clearTimeout(this.timer)
        this.timer = window.setTimeout(() => inBackground(this.look()), REST_MS)
      }
      private async look(): Promise<void> {
        const { view } = this
        const before = view.state
        // Without the focus what is shown stays: it must still be there to click on coming back from another window.
        if (!view.hasFocus && !manager.active) return
        if (!before.field(editorInfoField, false)?.file || !canHear(view, manager)) return this.show(Decoration.none)
        await load(view)
        if (view.state !== before || !view.dom.isConnected || manager.active) return
        const found = lookUp(view, manager)
        const end = before.doc.lineAt(before.selection.main.head).to
        this.show(found ? Decoration.set(Decoration.widget({ widget: new HearWidget(found, (v) => inBackground(hear(v))), side: 1 }).range(end)) : Decoration.none)
      }
      private show(decorations: DecorationSet): void {
        if (decorations === this.decorations) return
        this.decorations = decorations
        this.view.dispatch({})
      }
      destroy(): void {
        manager.offref(this.starts)
        window.clearTimeout(this.timer)
      }
    },
    { decorations: (plugin) => plugin.decorations },
  )

  const escape = Prec.highest(
    EditorView.domEventHandlers({
      keydown: (event, view) => {
        if (event.key !== "Escape" || event.isComposing || !view.state.field(panel, false)) return false
        view.dispatch({ effects: closePanel.of(null) })
        return true
      },
    }),
  )
  return { extension: [panel, hint, escape], hear }
}
