import { AbstractInputSuggest, type EventRef, Modal, Notice, setIcon, type App } from "obsidian"
import { inBackground } from "../background.ts"
import { t } from "../i18n/index.ts"
import { MIN_VOICE_LINES } from "../llm/speakerGuess.ts"
import type { MeetingSession } from "../meeting/session.ts"
import { cleanName, MAX_NAME, namedText, stretchesUnsure, type Voice } from "../meeting/speakerNames.ts"
import { formatClock, type SpeakerGuess, type SpeakerName, type Utterance } from "../meeting/types.ts"
import { speakerChip } from "./speakerChip.ts"

class NameSuggest extends AbstractInputSuggest<string> {
  private readonly input: HTMLInputElement
  private readonly names: string[]
  private readonly others: string[]

  constructor(app: App, input: HTMLInputElement, names: string[], others: string[]) {
    super(app, input)
    this.input = input
    this.names = names
    this.others = others
  }

  protected getSuggestions(query: string): string[] {
    const q = query.trim().toLowerCase()
    // Someone from another meeting is offered once typing begins; before that the list would be of people who are not here.
    return [...new Set(q ? [...this.names, ...this.others] : this.names)].filter((n) => n.toLowerCase().includes(q) && n !== query).slice(0, 8)
  }

  renderSuggestion(name: string, el: HTMLElement): void {
    el.setText(name)
  }

  override selectSuggestion(name: string): void {
    this.setValue(name)
    this.input.dispatchEvent(new Event("input"))
    this.close()
  }
}

export interface SpeakersOptions {
  /** Names to offer: those of this meeting and its note. */
  names: string[]
  /** Names given in other meetings. */
  others: string[]
  /** The voice to start at. */
  focus?: { id: string; from: number }
  /** Asks about the model service if needed, then has the model propose names. False when the user declined. */
  guess(): Promise<boolean>
}

/** A line that lets one recognize a voice: long enough to hear, early enough to remember. */
function sampleOf(voice: Voice): Utterance {
  return voice.lines.slice(0, 30).reduce((best, u) => (u.text.length > best.text.length ? u : best))
}

/** Names typed and not saved when the dialog was closed by Escape or a click beside it, for when it is opened again. */
const drafts = new WeakMap<MeetingSession, Map<string, string>>()

const key = (v: { id: string; from: number }) => `${v.from}:${v.id}`

/** Who is who: every voice of the meeting with what it said, and a field for its name. */
export class SpeakersModal extends Modal {
  private readonly session: MeetingSession
  private readonly options: SpeakersOptions
  /** What the fields hold, kept when the list is drawn again after the model answered. */
  private readonly typed = new Map<string, string>()
  private readonly inputs = new Map<string, HTMLInputElement>()
  private showFew = false
  private listEl!: HTMLElement
  private statusEl!: HTMLElement
  private askButton!: HTMLButtonElement
  private takeAllButton!: HTMLButtonElement
  private audio: HTMLAudioElement | undefined
  private playing: HTMLElement | undefined
  /** Saved or given up: nothing typed is to be kept. */
  private settled = false
  /** The state of the proposals the list was drawn with. */
  private shown = ""
  private listener: EventRef | undefined

  constructor(app: App, session: MeetingSession, options: SpeakersOptions) {
    super(app)
    this.session = session
    this.options = options
  }

  override onOpen(): void {
    this.modalEl.addClass("ml-modal", "ml-speakers-modal")
    this.setTitle(t("speakers.title"))
    const { contentEl, session } = this
    contentEl.createDiv({ cls: "ml-speakers-intro", text: t("speakers.intro") })
    if (stretchesUnsure(session.meta)) contentEl.createDiv({ cls: "ml-speakers-unsure", text: t("speakers.unsure") })
    for (const v of session.voices) this.typed.set(key(v), v.name ?? "")
    const draft = drafts.get(session)
    for (const [k, name] of draft ?? []) if (this.typed.has(k)) this.typed.set(k, name)
    this.listEl = contentEl.createDiv({ cls: "ml-voices", attr: { tabindex: "-1" } })
    this.statusEl = contentEl.createDiv({ cls: "ml-modal-status", attr: { role: "status" } })
    const buttons = contentEl.createDiv({ cls: "modal-button-container" })
    this.askButton = buttons.createEl("button", { cls: "ml-speakers-ask", text: t("speakers.ask") })
    this.askButton.addEventListener("click", () => void this.ask())
    this.takeAllButton = buttons.createEl("button")
    this.takeAllButton.addEventListener("click", () => {
      for (const g of this.offered()) this.fill(g)
      this.renderActions()
    })
    buttons.createEl("button", { text: t("common.cancel") }).addEventListener("click", () => {
      this.settled = true
      this.close()
    })
    buttons.createEl("button", { cls: "mod-cta", text: t("speakers.save") }).addEventListener("click", () => this.save())
    this.render()
    this.shown = this.guessState()
    this.listener = session.on("change", () => this.onSessionChange())
    const focus = this.options.focus
    const voice = focus && session.voices.find((v) => key(v) === key(focus))
    if (voice && voice.lines.length < MIN_VOICE_LINES && !this.showFew) {
      this.showFew = true
      this.render()
    }
    if (draft) this.statusEl.setText(t("speakers.draft"))
  }

  /** Obsidian puts the cursor in the first field once a dialog is open: the wrong voice when another was clicked, and a list of names over the next. */
  override open(): void {
    super.open()
    const focus = this.options.focus
    const input = focus && this.inputs.get(key(focus))
    ;(input ?? this.listEl).focus()
    input?.scrollIntoView({ block: "center" })
  }

  private guessState(): string {
    return JSON.stringify([this.session.guessing, this.session.openGuesses])
  }

  /** The model may be asked by the meeting itself, when it ends: what comes of it shows here too, without disturbing who is typing. */
  private onSessionChange(): void {
    const state = this.guessState()
    if (state === this.shown) return
    this.shown = state
    const typing = [...this.inputs].find(([, input]) => input === document.activeElement)
    const caret = typing?.[1].selectionStart ?? null
    const scroll = this.listEl.scrollTop
    this.render()
    this.listEl.scrollTop = scroll
    const input = typing && this.inputs.get(typing[0])
    input?.focus({ preventScroll: true })
    input?.setSelectionRange(caret, caret)
    const { guessing } = this.session
    this.statusEl.toggleClass("is-error", guessing.status === "error")
    this.statusEl.setText(guessing.status === "running" ? t("speakers.asking") : guessing.status === "error" ? t("speakers.failed", guessing.message) : "")
  }

  /** Proposals whose field is still empty. */
  private offered(): SpeakerGuess[] {
    return this.session.openGuesses.filter((g) => !this.typed.get(key(g))?.trim())
  }

  private fill(g: SpeakerGuess): void {
    this.typed.set(key(g), g.name)
    const input = this.inputs.get(key(g))
    if (input) input.value = g.name
  }

  private render(): void {
    this.stopAudio()
    this.listEl.empty()
    this.inputs.clear()
    const voices = this.session.voices
    const total = voices.reduce((sum, v) => sum + v.spokenMs, 0) || 1
    const stretches = new Set(voices.map((v) => v.from)).size
    const minor = (v: Voice) => v.lines.length < MIN_VOICE_LINES && !v.name
    let from = -1
    for (const v of voices) {
      if (!this.showFew && minor(v)) continue
      if (stretches > 1 && v.from !== from) this.listEl.createDiv({ cls: "ml-voices-stretch", text: t(v.from ? "speakers.stretch" : "speakers.stretchFirst", formatClock(v.from, true)) })
      from = v.from
      this.renderVoice(v, v.spokenMs / total)
    }
    const few = voices.filter(minor).length
    if (few && !this.showFew) {
      this.listEl.createEl("button", { cls: "ml-link ml-voices-few", text: t("speakers.few", few) }).addEventListener("click", () => {
        this.showFew = true
        this.render()
      })
    }
    this.renderActions()
  }

  private renderVoice(v: Voice, share: number): void {
    const { session } = this
    const row = this.listEl.createDiv({ cls: "ml-voice" })
    const head = row.createDiv({ cls: "ml-voice-head" })
    speakerChip(head, session, { speaker: v.id, startMs: v.from }, false)
    head.createSpan({ cls: "ml-voice-share", text: t("speakers.share", formatClock(v.spokenMs), Math.round(share * 100), v.lines.length) })
    const input = head.createEl("input", { cls: "ml-voice-name", attr: { type: "text", maxlength: String(MAX_NAME), spellcheck: "false", placeholder: t("speakers.placeholder"), "aria-label": t("speakers.nameOf", v.id) } })
    input.value = this.typed.get(key(v)) ?? ""
    this.inputs.set(key(v), input)
    new NameSuggest(this.app, input, this.options.names, this.options.others)
    input.addEventListener("input", () => {
      this.typed.set(key(v), input.value)
      this.renderActions()
    })
    // What cannot be kept is taken out where it can be seen, not when saving.
    input.addEventListener("change", () => {
      input.value = cleanName(input.value)
      this.typed.set(key(v), input.value)
      this.renderActions()
    })
    this.quote(row, sampleOf(v), false)
    const guess = session.openGuesses.find((g) => key(g) === key(v))
    if (!guess) return
    const offer = row.createDiv({ cls: "ml-voice-guess" })
    const line = offer.createDiv({ cls: "ml-voice-guess-head" })
    line.createSpan({ text: t("speakers.guess") })
    line.createEl("strong", { text: guess.name })
    const take = line.createEl("button", { cls: "ml-btn is-small", text: t("speakers.take") })
    take.addEventListener("click", () => {
      this.fill(guess)
      this.renderActions()
    })
    const evidence = session.utterances.find((u) => Math.round(u.startMs) === guess.t)
    if (evidence) this.quote(offer, evidence, true)
  }

  /** What was said, with the way to hear it. While recording there is none: the microphone would pick it up. */
  private quote(parent: HTMLElement, u: Utterance, withSpeaker: boolean): void {
    const el = parent.createDiv({ cls: "ml-voice-quote" })
    if (this.session.status !== "recording") {
      const play = el.createEl("button", { cls: "ml-icon-btn", attr: { "aria-label": t("speakers.play", formatClock(u.startMs)) } })
      setIcon(play, "play")
      play.addEventListener("click", () => this.play(u, play))
    }
    el.createSpan({ cls: "ml-voice-time", text: formatClock(u.startMs) })
    el.createSpan({ text: withSpeaker ? namedText(u, this.session.speakerNameOf(u), this.session.noteLang) : u.text })
  }

  private play(u: Utterance, button: HTMLElement): void {
    const again = this.playing === button
    this.stopAudio()
    if (again) return
    const segment = this.session.meta.segments.find((s) => u.startMs >= s.startMs && u.startMs < s.startMs + s.durationMs)
    if (!segment) return
    const audio = new Audio(this.session.resourceUrl(segment.file))
    this.audio = audio
    this.playing = button
    setIcon(button, "square")
    // A little before and after: times come from the recognizer and may cut into the first word.
    const end = (u.endMs - segment.startMs) / 1000 + 0.3
    audio.addEventListener("loadedmetadata", () => (audio.currentTime = Math.max(0, (u.startMs - segment.startMs) / 1000 - 0.2)), { once: true })
    audio.addEventListener("timeupdate", () => audio.currentTime >= end && this.audio === audio && this.stopAudio())
    audio.addEventListener("ended", () => this.audio === audio && this.stopAudio())
    audio.play().catch((error: Error) => {
      if (this.audio !== audio) return
      this.stopAudio()
      new Notice(t("speakers.playFailed", error.message))
    })
  }

  private stopAudio(): void {
    this.audio?.pause()
    this.audio = undefined
    if (this.playing) setIcon(this.playing, "play")
    this.playing = undefined
  }

  private renderActions(): void {
    const offered = this.offered().length
    const running = this.session.guessing.status === "running"
    this.takeAllButton.setText(t("speakers.takeAll", offered))
    this.takeAllButton.toggle(offered > 1)
    // Asking again is for voices without a name or a proposal.
    const open = this.session.voices.some((v) => v.lines.length >= MIN_VOICE_LINES && !this.typed.get(key(v))?.trim() && !this.session.openGuesses.some((g) => key(g) === key(v)))
    this.askButton.toggle(open)
    this.askButton.disabled = running
    this.askButton.setText(t(running ? "speakers.asking" : "speakers.ask"))
  }

  private async ask(): Promise<void> {
    const problem = this.session.llmProblem
    this.statusEl.toggleClass("is-error", problem !== undefined)
    if (problem) return this.statusEl.setText(t("notice.configureFirst", problem))
    this.askButton.disabled = true
    this.statusEl.setText(t("speakers.asking"))
    const before = this.session.openGuesses.length
    try {
      if (!(await this.options.guess())) {
        this.statusEl.setText("")
        return
      }
      this.statusEl.setText(this.session.openGuesses.length > before ? "" : t("speakers.noneFound"))
    } catch (error) {
      this.statusEl.addClass("is-error")
      this.statusEl.setText(t("speakers.failed", (error as Error).message))
    } finally {
      if (this.listEl.isConnected) this.render()
    }
  }

  private changes(): SpeakerName[] {
    return this.session.voices.map((v) => ({ id: v.id, from: v.from, name: cleanName(this.typed.get(key(v)) ?? ""), was: v.name ?? "" })).filter((v) => v.name !== v.was).map(({ id, from, name }) => ({ id, from, name }))
  }

  private save(): void {
    const changes = this.changes()
    this.settled = true
    this.close()
    if (changes.length) inBackground(this.session.nameSpeakers(changes).then(() => new Notice(t("speakers.saved"))))
  }

  override onClose(): void {
    const unsaved = this.settled ? [] : this.changes()
    if (unsaved.length) drafts.set(this.session, new Map(unsaved.map((v) => [key(v), v.name])))
    else drafts.delete(this.session)
    if (this.listener) this.session.offref(this.listener)
    this.stopAudio()
    this.contentEl.empty()
  }
}
