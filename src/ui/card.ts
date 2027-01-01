import { MarkdownRenderChild, Menu, Notice, TFile, setIcon, type App, type EventRef, type Events, type MarkdownPostProcessorContext } from "obsidian"
import { inBackground } from "../background.ts"
import { liveIsLocal, withLlmConsent, type Destination } from "../consent.ts"
import { t, type Key } from "../i18n/index.ts"
import type { LlmClient } from "../llm/client.ts"
import type { MeetingManager } from "../meeting/manager.ts"
import type { MeetingSession } from "../meeting/session.ts"
import { formatClock, formatShortDateTime, type MeetingStatus, type Utterance } from "../meeting/types.ts"
import { platformText } from "../platform.ts"
import type { MeetingLiveSettings } from "../settings.ts"
import { asrChipLabel, asrChipTone } from "./asrChip.ts"
import { TimelinePlayer } from "./player.ts"
import { speakerChip } from "./speakerChip.ts"
import { TranscriptPane } from "./transcriptPane.ts"
import { Waveform } from "./waveform.ts"

export interface CardHost {
  app: App
  manager: MeetingManager
  settings: MeetingLiveSettings
  /** The live recognizer under the current settings: its display name and why it cannot be used, if it cannot. */
  asr(): { name: string; problem?: string }
  llm(): LlmClient
  ensureConsent(kinds?: Destination["kind"][]): Promise<boolean>
  openMinutes(session: MeetingSession): Promise<void>
  /** Shows who is who, at the voice of `u` when given. */
  openSpeakers(session: MeetingSession, u?: Utterance): Promise<void>
  /** Summarizes what is new, after asking about the model service if it is a new one. */
  summarize(session: MeetingSession): Promise<void>
  /** Agrees to the current model service and lets the summaries that waited for it go out. */
  confirmLlm(session: MeetingSession): Promise<void>
  /** Opens the plugin's settings, on the form that adds an account when `addAccount` is set. */
  openSettings(addAccount?: boolean): void
  openPath(path: string): void
  revealFolder(session: MeetingSession): void
  saveSettings(): Promise<void>
}

const STATUS_LABEL = {
  idle: "card.status.idle",
  recording: "card.status.recording",
  paused: "card.status.paused",
  stopping: "card.status.stopping",
  ended: "card.status.ended",
  interrupted: "card.status.interrupted",
} as const satisfies Record<MeetingStatus, Key>

/** Events that must not reach the editor, so interacting with the card never moves the cursor into the block. */
const ISOLATED_EVENTS = ["mousedown", "pointerdown", "keydown", "keyup", "keypress", "beforeinput", "input", "paste", "cut", "dragstart", "drop"] as const

export function parseBlockId(source: string): string | undefined {
  return /^\s*id\s*:\s*(m-[\w-]+)\s*$/m.exec(source)?.[1]
}

export class MeetingCard extends MarkdownRenderChild {
  private readonly host: CardHost
  private readonly id: string | undefined
  private readonly ctx: MarkdownPostProcessorContext
  private session: MeetingSession | undefined
  private refs: [Events, EventRef][] = []
  private root!: HTMLElement
  private statusEl!: HTMLElement
  private statusText!: HTMLElement
  private metaText!: HTMLElement
  private metaEl!: HTMLElement
  private statusLine!: HTMLElement
  private statusItems!: HTMLElement
  private titleInput!: HTMLInputElement
  private titleWrap!: HTMLElement
  private clockEl!: HTMLElement
  private controls!: HTMLElement
  private chips!: HTMLElement
  private alertEl!: HTMLElement
  private captionEl!: HTMLElement
  private body!: HTMLElement
  private footRow!: HTMLElement
  private waveform: Waveform | undefined
  private transcript: TranscriptPane | undefined
  private player: TimelinePlayer | undefined
  private bodyMode: "hero" | "transcript" | undefined
  private busy = false
  private controlsKey = ""

  constructor(containerEl: HTMLElement, host: CardHost, id: string | undefined, ctx: MarkdownPostProcessorContext) {
    super(containerEl)
    this.host = host
    this.id = id
    this.ctx = ctx
  }

  override onload(): void {
    inBackground(this.mount())
  }

  private async mount(): Promise<void> {
    const el = this.containerEl
    el.addClass("ml-host")
    for (const type of ISOLATED_EVENTS) this.registerDomEvent(el, type, (e) => e.stopPropagation())
    const placeholder = el.createDiv({ cls: "ml-card is-loading" })
    placeholder.createDiv({ cls: "ml-loading-bar" })
    // A meeting that cannot be read (a damaged meeting.json) shows as missing, with the way to look again, instead of a card stuck loading.
    const session = this.id ? await this.host.manager.get(this.id).catch((error: Error) => (console.error("[meeting-live]", error), undefined)) : undefined
    placeholder.remove()
    if (!session) {
      this.renderMissing()
      return
    }
    this.session = session
    this.build()
    const on = (name: string, fn: (...args: unknown[]) => void) => this.refs.push([session, session.on(name, fn)])
    on("change", () => this.update())
    on("utterance", (u) => {
      this.transcript?.append(u as Utterance)
      this.renderCaption()
    })
    on("retext", () => {
      this.transcript?.refreshTexts()
      this.renderCaption()
    })
    on("speakers", () => {
      this.transcript?.refreshSpeakers()
      this.renderCaption()
    })
    on("interim", () => {
      this.transcript?.renderInterim()
      this.renderCaption()
    })
    on("gap", () => {
      this.transcript?.gapsChanged()
      this.player?.refresh()
    })
    on("summary", () => {
      this.renderAlert()
      this.renderChips()
      this.player?.refresh()
    })
    this.refs.push([this.host.manager, this.host.manager.on("active", () => this.update())])
    this.refs.push([this.host.manager, this.host.manager.on("replaced", (id) => id === this.id && this.rerender())])
    this.registerInterval(window.setInterval(() => this.tick(), 500))
    // Meetings summarized before summaries moved into the note get their section written once.
    // Not for another computer's meeting, which that one may be writing at this moment.
    if (this.host.manager.isMine(session.meta) && session.meta.summaries.some((s) => s.status === "done")) void session.publishSummary()
  }

  override onunload(): void {
    for (const [source, ref] of this.refs) source.offref(ref)
    this.refs = []
    this.waveform?.stop()
    this.transcript?.destroy()
    this.player?.destroy()
  }

  // ---------------------------------------------------------------- structure

  private renderMissing(): void {
    const card = this.containerEl.createDiv({ cls: "ml-card is-missing" })
    const box = card.createDiv({ cls: "ml-missing" })
    setIcon(box.createDiv({ cls: "ml-missing-icon" }), "audio-lines")
    const text = box.createDiv({ cls: "ml-missing-text" })
    if (this.id) {
      text.createDiv({ cls: "ml-missing-title", text: t("card.missing.title") })
      text.createDiv({ cls: "ml-missing-sub", text: t("card.missing.sub", this.id, this.host.settings.folder) })
      const retry = box.createEl("button", { cls: "ml-btn", text: t("card.missing.rescan") })
      retry.addEventListener("click", () => inBackground(this.rescan()))
    } else {
      text.createDiv({ cls: "ml-missing-title", text: t("card.unlinked.title") })
      text.createDiv({ cls: "ml-missing-sub", text: t("card.unlinked.sub") })
      const create = box.createEl("button", { cls: "ml-btn is-primary", text: t("card.unlinked.create") })
      create.addEventListener("click", () => inBackground(this.createAndLink()))
    }
  }

  private async rescan(): Promise<void> {
    await this.host.manager.reindex()
    if (await this.host.manager.get(this.id!)) this.rerender()
    else new Notice(t("card.missing.stillNot"))
  }

  private async createAndLink(): Promise<void> {
    const file = this.host.app.vault.getAbstractFileByPath(this.ctx.sourcePath)
    const info = this.ctx.getSectionInfo(this.containerEl)
    if (!(file instanceof TFile) || !info) {
      new Notice(t("card.unlinked.noBlock"))
      return
    }
    const session = await this.host.manager.create(file.basename, file.path)
    await this.host.app.vault.process(file, (data) => {
      const lines = data.split("\n")
      const fence = lines[info.lineStart].match(/^\s*(`{3,}|~{3,})/)?.[1] ?? "```"
      lines.splice(info.lineStart, info.lineEnd - info.lineStart + 1, `${fence}meeting-live`, `id: ${session.id}`, fence)
      return lines.join("\n")
    })
  }

  private rerender(): void {
    // All of it, or every rebuild would leave its timers and listeners behind.
    this.unload()
    this.containerEl.empty()
    this.session = this.transcript = this.waveform = this.player = this.bodyMode = undefined
    this.controlsKey = ""
    this.load()
  }

  private build(): void {
    const session = this.session!
    this.root = this.containerEl.createDiv({ cls: "ml-card" })
    // A click anywhere on the capsule that is not a control or the title expands it.
    this.root.addEventListener("click", (e) => {
      if (session.meta.collapsed && !(e.target as HTMLElement).closest("button, input")) session.setCollapsed(false)
    })

    const head = this.root.createDiv({ cls: "ml-head" })
    const main = head.createDiv({ cls: "ml-head-main" })
    // The wrapper mirrors the value in a hidden copy so the input is exactly as wide as its text.
    this.titleWrap = main.createSpan({ cls: "ml-title-wrap" })
    this.titleInput = this.titleWrap.createEl("input", { cls: "ml-title", attr: { type: "text", size: "1", spellcheck: "false", "aria-label": t("card.titleLabel") } })
    this.setTitle(session.meta.title)
    this.titleInput.addEventListener("input", () => (this.titleWrap.dataset.value = this.titleInput.value))
    this.titleInput.addEventListener("change", () => session.rename(this.titleInput.value))
    this.titleInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.titleInput.blur()
      if (e.key === "Escape") {
        this.setTitle(session.meta.title)
        this.titleInput.blur()
      }
    })
    // The status pill sits beside the chips, not in them: the chips' row may be squeezed to nothing, the pill never is.
    this.statusEl = main.createSpan({ cls: "ml-status" })
    this.statusEl.createSpan({ cls: "ml-dot" })
    this.statusText = this.statusEl.createSpan()
    this.metaEl = main.createDiv({ cls: "ml-meta" })
    // Chips live in the status line of the expanded card and move up into the header row of the capsule.
    this.chips = createSpan({ cls: "ml-chips" })

    const side = head.createDiv({ cls: "ml-head-side" })
    const meter = side.createDiv({ cls: "ml-meter" })
    this.clockEl = meter.createDiv({ cls: "ml-clock" })
    this.waveform = new Waveform(meter, session)
    this.controls = side.createDiv({ cls: "ml-controls" })

    this.alertEl = this.root.createDiv({ cls: "ml-alert" })
    this.body = this.root.createDiv({ cls: "ml-body" })

    // Hangs below the capsule, outside the card, so the pill keeps its shape.
    this.captionEl = this.containerEl.createDiv({ cls: "ml-caption", attr: { "aria-live": "polite" } })
    const foot = this.root.createDiv({ cls: "ml-foot" })
    this.player = new TimelinePlayer(foot, session)
    this.player.onPosition = (ms, playing) => this.transcript?.setPlaying(playing ? ms : undefined)
    this.footRow = foot.createDiv({ cls: "ml-foot-row" })
    this.statusLine = this.root.createDiv({ cls: "ml-statusline" })
    this.statusItems = this.statusLine.createDiv({ cls: "ml-statusline-items" })
    this.metaText = this.statusLine.createSpan({ cls: "ml-meta-text" })
    this.update()
  }

  private setTitle(title: string): void {
    this.titleInput.value = title
    this.titleWrap.dataset.value = title
  }

  private buildBody(mode: "hero" | "transcript"): void {
    this.bodyMode = mode
    this.body.empty()
    this.transcript = undefined
    this.root.toggleClass("is-hero", mode === "hero")
    if (mode === "hero") return this.buildHero()
    const session = this.session!
    const actions = createDiv({ cls: "ml-pane-actions" })
    this.iconButton(actions, "copy", t("card.copyAll"), () => {
      inBackground(navigator.clipboard.writeText(this.transcript?.plainText() ?? "").then(() => new Notice(t("card.copied"))))
    })
    this.iconButton(actions, "file-text", t("card.openRaw"), () => this.host.openPath(session.transcriptPath))
    this.transcript = new TranscriptPane(this.body, session, actions)
    this.transcript.onSeek = (ms) => void this.player?.play(ms)
    this.transcript.onSpeakers = (u) => inBackground(this.host.openSpeakers(session, u))
  }

  private buildHero(): void {
    const hero = this.body.createDiv({ cls: "ml-hero" })
    const intro = hero.createDiv({ cls: "ml-hero-intro" })
    intro.createDiv({ cls: "ml-hero-title", text: t("card.hero.title") })
    intro.createDiv({ cls: "ml-hero-sub", text: t("card.hero.sub") })
    const checks = hero.createDiv({ cls: "ml-checks" })
    const settings = this.host.settings
    const asr = this.host.asr()
    const llmProblem = this.session!.llmProblem
    const check = (ok: boolean, icon: string, title: string, detail: string, noAccount = false) => {
      const row = checks.createDiv({ cls: `ml-check ${ok ? "is-ok" : "is-off"}` })
      setIcon(row.createSpan({ cls: "ml-check-icon" }), icon)
      const label = row.createDiv({ cls: "ml-check-text" })
      label.createSpan({ cls: "ml-check-title", text: title })
      label.createSpan({ cls: "ml-check-detail", text: detail })
      if (ok) {
        row.createSpan({ cls: "ml-check-state", text: t("card.check.ready") })
      } else {
        // With no account for the job, the way out is to add one, so that is where the link goes.
        const fix = row.createEl("button", { cls: "ml-link", text: t(noAccount ? "card.check.addAccount" : "card.check.fix") })
        fix.addEventListener("click", () => this.host.openSettings(noAccount))
      }
    }
    check(true, "mic", t("card.check.recording"), t("card.check.recordingDetail", settings.audioFormat === "ogg" ? t("card.check.opus") : t("card.check.wav"), settings.folder))
    check(!asr.problem, "captions", t("card.check.live"), asr.problem ? t("card.check.liveProblem", asr.problem) : t("card.check.liveOk", asr.name), !settings.roles.live)
    check(!llmProblem, "list", t("card.check.summary"), llmProblem ? t("card.check.summaryProblem", llmProblem) : t("card.check.summaryOk", settings.summaryIntervalMin, this.host.llm().model), !settings.roles.llm.account)
    // Without a live account no audio is sent anywhere, so there is nothing to say about where it goes.
    if (settings.roles.live) hero.createDiv({ cls: "ml-privacy", text: t(liveIsLocal(settings) ? "card.privacyLocal" : "card.privacy", asr.name) })
  }

  private iconButton(parent: HTMLElement, icon: string, label: string, action: () => void): HTMLButtonElement {
    const b = parent.createEl("button", { cls: "ml-icon-btn", attr: { "aria-label": label } })
    setIcon(b, icon)
    b.addEventListener("click", action)
    return b
  }

  // ---------------------------------------------------------------- updates

  private update(): void {
    const session = this.session
    if (!session || !this.root) return
    const status = session.status
    this.root.dataset.status = status
    this.statusEl.dataset.status = status
    this.statusText.setText(t(session.elsewhere ? "card.status.elsewhere" : STATUS_LABEL[status]))
    this.titleInput.readOnly = session.elsewhere
    if (activeDocument.activeElement !== this.titleInput) this.setTitle(session.meta.title)
    this.root.toggleClass("is-capsule", !!session.meta.collapsed)
    const chipsHome = session.meta.collapsed ? this.metaEl : this.statusItems
    if (this.chips.parentElement !== chipsHome) chipsHome.appendChild(this.chips)
    this.renderCaption()

    const mode = status === "idle" && session.meta.segments.length === 0 ? "hero" : "transcript"
    if (mode !== this.bodyMode) this.buildBody(mode)

    if (status === "recording") this.waveform?.start()
    else {
      this.waveform?.stop()
      this.waveform?.draw(true)
    }
    this.renderControls()
    this.renderAlert()
    this.tick()
    this.transcript?.updateMeta()
    this.player?.refresh()
    this.renderFoot()
  }

  private tick(): void {
    const session = this.session
    if (!session || !this.root?.isConnected) return
    this.clockEl.setText(formatClock(session.durationMs, true))
    const parts = [formatShortDateTime(new Date(session.meta.createdAt))]
    if (session.status === "ended" || session.status === "interrupted") {
      parts.push(t("card.meta.utterances", session.utterances.length))
      if (session.meta.summaries.length) parts.push(t("card.meta.stages", session.meta.summaries.length))
    }
    // Said while the meeting runs too, so it is plain whether the model changed anything.
    if (session.cleanedLines) parts.push(t("card.meta.cleaned", session.cleanedLines))
    this.metaText.setText(parts.join(" · "))
    this.renderChips()
    this.player?.refresh()
    this.root.toggleClass("is-playing", !!this.player?.playing)
  }

  private renderChips(): void {
    const session = this.session!
    const chips: { icon: string; text: string; tone: string; title?: string; action?: () => void }[] = []
    if (session.status !== "idle" || session.meta.segments.length) {
      const live = session.status === "recording" || session.status === "paused" || session.status === "stopping"
      if (live) {
        const tone = asrChipTone(session.asrState)
        const labelKey = asrChipLabel(session.asrAfterPause, session.asrState, session.asrDetail)
        const label = labelKey ? t(labelKey) : ""
        const backlog = session.asrBacklogMs
        const text = session.asrState === "reconnecting" && backlog > 1500 ? t("card.chip.buffered", label, Math.round(backlog / 1000)) : label
        chips.push({ icon: session.asrState === "live" ? "audio-lines" : session.asrState === "failed" || session.asrState === "reconnecting" ? "wifi-off" : "captions", text, tone, title: session.asrDetail })
      }
      if (!session.llmProblem && session.status === "recording" && this.host.settings.autoSummary) {
        const running = session.arranging || session.meta.summaries.some((s) => s.status === "running")
        chips.push({ icon: running ? "list" : "timer", text: running ? t("card.chip.summarizing") : t("card.chip.nextSummary", formatClock(Math.max(0, session.nextSummaryInMs))), tone: running ? "busy" : "idle" })
      }
      if (!session.llmProblem) {
        const failed = session.meta.summaries.filter((s) => s.status === "failed").length
        if (failed) chips.push({ icon: "triangle-alert", text: failed > 1 ? t("card.chip.summariesFailed", failed) : t("card.chip.summaryFailed"), tone: "warn" })
        else if (session.arranging && !session.isLive) chips.push({ icon: "list", text: t("card.chip.arranging"), tone: "busy" })
        else if (session.meta.arrangement?.error && !session.arranging) chips.push({ icon: "triangle-alert", text: t("card.chip.arrangeFailed"), tone: "warn" })
      }
      const guesses = session.isLive ? 0 : session.openGuesses.length
      if (guesses) chips.push({ icon: "users", text: t("card.chip.guesses", guesses), tone: "info", action: () => inBackground(this.host.openSpeakers(session)) })
      const save = session.saveState
      chips.push({ icon: save === "error" ? "triangle-alert" : "check", text: save === "error" ? t("card.chip.saveFailed") : save === "saving" ? t("card.chip.saving") : t("card.chip.saved"), tone: save === "error" ? "error" : "idle" })
      // Least important last: it is the first to drop when the header runs out of room.
      if (live && session.deviceLabel) chips.push({ icon: "mic", text: session.deviceLabel.replace(/^(?:Default|Communications) - /, "").replace(/\s*\(.*\)$/, ""), tone: "idle" })
    }
    const key = JSON.stringify(chips.map((c) => [c.icon, c.text, c.tone, c.title]))
    if (this.chips.dataset.key === key) return
    this.chips.dataset.key = key
    this.chips.empty()
    for (const chip of chips) {
      const el = this.chips.createEl(chip.action ? "button" : "span", { cls: "ml-chip", attr: chip.title ? { "aria-label": chip.title } : {} })
      if (chip.action) el.addEventListener("click", chip.action)
      el.dataset.tone = chip.tone
      setIcon(el.createSpan({ cls: "ml-chip-icon" }), chip.icon)
      el.createSpan({ text: chip.text })
    }
  }

  private renderControls(): void {
    const session = this.session!
    const status = session.status
    const blocked = this.host.manager.active && this.host.manager.active !== session
    const collapsed = !!session.meta.collapsed
    const key = `${session.elsewhere}:${status}:${this.busy}:${blocked}:${collapsed}`
    if (key === this.controlsKey) return
    this.controlsKey = key
    this.controls.empty()
    const button = (cls: string, icon: string, label: string, action: () => Promise<void> | void, disabled = false) => {
      const b = this.controls.createEl("button", { cls: `ml-ctl ${cls}` })
      setIcon(b.createSpan({ cls: "ml-ctl-icon" }), icon)
      b.createSpan({ cls: "ml-ctl-label", text: label })
      b.disabled = disabled || this.busy
      b.addEventListener("click", () => void this.run(action))
      return b
    }
    if (session.elsewhere) {
      // Nothing to press: the computer that records has the buttons.
    } else if (status === "stopping") {
      const b = button("is-wait", "loader", t("card.ctl.wrapping"), () => undefined, true)
      b.addClass("is-spinning")
    } else if (status === "recording") {
      button("is-secondary", "pause", t("card.ctl.pause"), () => session.pause())
      button("is-stop", "square", t("card.ctl.end"), () => session.stop())
    } else if (status === "paused" || status === "interrupted") {
      button("is-record", "circle", t("card.ctl.resume"), () => this.startRecording(), !!blocked)
      button("is-stop", "square", t("card.ctl.end"), () => session.stop())
    } else if (status === "ended") {
      button("is-secondary", "mic", t("card.ctl.resumeRecording"), () => this.startRecording(), !!blocked)
    } else {
      button("is-record is-hero", "circle", t("card.ctl.start"), () => this.startRecording(), !!blocked)
    }
    const fold = this.controls.createEl("button", { cls: "ml-ctl is-fold", attr: { "aria-label": collapsed ? t("card.ctl.expand") : t("card.ctl.collapse"), "aria-expanded": String(!collapsed) } })
    setIcon(fold, collapsed ? "chevrons-up-down" : "chevrons-down-up")
    fold.addEventListener("click", () => session.setCollapsed(!collapsed))
    const more = this.controls.createEl("button", { cls: "ml-ctl is-more", attr: { "aria-label": t("card.ctl.more") } })
    setIcon(more, "ellipsis")
    more.addEventListener("click", (e) => this.openMenu(e))
  }

  private async run(action: () => Promise<void> | void): Promise<void> {
    this.busy = true
    this.renderControls()
    try {
      await action()
    } catch (error) {
      new Notice((error as Error).message)
    } finally {
      this.busy = false
      this.controlsKey = ""
      this.update()
    }
  }

  private async startRecording(): Promise<void> {
    if (!(await this.host.ensureConsent())) return
    await this.session!.start()
  }

  private summarizeNow(): void {
    inBackground(this.host.summarize(this.session!))
  }

  /** Runs an action that sends text to the model service once the user has agreed to where that is. */
  private withLlm(action: () => unknown): void {
    inBackground(withLlmConsent((kinds) => this.host.ensureConsent(kinds), action))
  }

  /** Retries the recognizer, which may now be another service than the one the run began with: its host needs the user's agreement first. */
  private retryAsr(): void {
    inBackground(this.host.ensureConsent(["live"]).then((agreed) => agreed && this.session?.retryAsr()))
  }

  private openMenu(event: MouseEvent): void {
    const session = this.session!
    const menu = new Menu()
    if (!session.elsewhere) menu.addItem((i) => i.setTitle(t("card.menu.summarize")).setIcon("list").onClick(() => this.summarizeNow()))
    if (session.isLive && (session.asrState === "failed" || session.asrState === "reconnecting")) {
      menu.addItem((i) => i.setTitle(t("card.menu.reconnect")).setIcon("refresh-cw").onClick(() => this.retryAsr()))
    }
    if (session.voices.length && !session.elsewhere) menu.addItem((i) => i.setTitle(t("card.menu.speakers")).setIcon("users").onClick(() => inBackground(this.host.openSpeakers(session))))
    if (!session.elsewhere) menu.addItem((i) => i.setTitle(t("card.menu.minutes")).setIcon("file-pen-line").onClick(() => inBackground(this.host.openMinutes(session))))
    menu.addSeparator()
    menu.addItem((i) => i.setTitle(t("card.menu.openRaw")).setIcon("captions").onClick(() => this.host.openPath(session.transcriptPath)))
    if (session.cleanedLines && !session.elsewhere) {
      menu.addItem((i) =>
        i
          .setTitle(t("card.menu.restore"))
          .setIcon("undo-2")
          .onClick(() => inBackground(session.restoreRecognized().then((n) => new Notice(t("notice.restored", n))))),
      )
    }
    menu.addItem((i) => i.setTitle(platformText("reveal")).setIcon("folder-open").onClick(() => this.host.revealFolder(session)))
    menu.addItem((i) =>
      i
        .setTitle(t("card.menu.copyId"))
        .setIcon("copy")
        .onClick(() => inBackground(navigator.clipboard.writeText(session.id))),
    )
    menu.addSeparator()
    menu.addItem((i) => i.setTitle(t("card.menu.settings")).setIcon("settings").onClick(() => this.host.openSettings()))
    menu.showAtMouseEvent(event)
  }

  private renderAlert(): void {
    const session = this.session!
    this.alertEl.empty()
    let tone = ""
    let text = ""
    const actions: [string, () => void][] = []
    if (session.elsewhere) {
      tone = "info"
      text = t("card.alert.elsewhere")
      actions.push([t("card.alert.takeOver"), () => void this.run(() => session.takeOver())])
    } else if (session.status === "interrupted") {
      tone = "warn"
      text = t("card.alert.interrupted", formatClock(session.durationMs, true))
    } else if (session.error) {
      tone = "error"
      text = session.error
      actions.push([t("card.alert.dismiss"), () => ((session.error = undefined), this.update())])
    } else if (session.isLive && session.asrState === "failed") {
      tone = "error"
      text = t("card.alert.asrStopped", session.asrDetail ?? t("common.unknownError"))
      actions.push([t("common.retry"), () => this.retryAsr()], [t("card.alert.settings"), () => this.host.openSettings()])
    } else if (session.isLive && session.asrState === "reconnecting") {
      tone = "warn"
      text = t("card.alert.reconnecting", session.asrName, session.asrDetail ?? "")
      actions.push([t("card.alert.reconnectNow"), () => this.retryAsr()])
    } else if (!session.llmProblem && !session.llmConsented && (session.meta.summaries.some((s) => s.status === "pending") || (session.isLive && this.host.settings.autoSummary))) {
      tone = "warn"
      text = t("card.alert.consent", this.host.llm().target)
      actions.push([t("card.alert.confirm"), () => inBackground(this.host.confirmLlm(session))])
    } else if (!session.llmProblem) {
      const failed = session.meta.summaries.filter((s) => s.status === "failed")
      const arrangement = session.meta.arrangement
      const backlog = session.arrangeBacklog.length
      if (failed.length) {
        tone = "warn"
        const last = failed[failed.length - 1]
        text = failed.length > 1 ? t("card.alert.summariesFailed", failed.length, last.error ?? t("common.unknownError")) : t("card.alert.summaryFailed", last.index, last.error ?? t("common.unknownError"))
        actions.push([t("common.retry"), () => this.withLlm(() => failed.forEach((s) => session.retrySummary(s.index)))])
      } else if (arrangement?.error && session.meta.status === "ended" && !session.arranging) {
        tone = "warn"
        text = t("card.alert.arrangeFailed", arrangement.error)
        actions.push([t("common.retry"), () => this.withLlm(() => session.arrangeTopics())])
      } else if (backlog > 0 && session.meta.status === "ended" && !session.arranging && session.meta.summaries.every((s) => s.status === "done" || s.status === "failed")) {
        tone = "warn"
        text = t("card.alert.backlog", backlog)
        actions.push([t("card.alert.arrange"), () => this.withLlm(() => session.arrangeTopics())])
      }
    }
    const guesses = session.isLive || session.elsewhere ? [] : session.openGuesses
    if (!text && guesses.length) {
      tone = "info"
      text = t("card.alert.guesses", [...new Set(guesses.map((g) => g.name))].join(t("card.alert.guessesSep")))
      actions.push([t("card.alert.guessesOpen"), () => inBackground(this.host.openSpeakers(session))], [t("card.alert.guessesDismiss"), () => session.dismissGuesses()])
    }
    this.alertEl.toggleClass("is-visible", !!text)
    if (!text) return
    this.alertEl.dataset.tone = tone
    setIcon(this.alertEl.createSpan({ cls: "ml-alert-icon" }), tone === "error" ? "circle-alert" : session.elsewhere ? "laptop" : tone === "info" ? "users" : "triangle-alert")
    this.alertEl.createDiv({ cls: "ml-alert-text", text })
    for (const [label, action] of actions) {
      const b = this.alertEl.createEl("button", { cls: "ml-link", text: label })
      b.addEventListener("click", action)
    }
  }

  /** Two subtitle lines under the capsule: the latest confirmed speech, then what is being recognized. */
  private renderCaption(): void {
    const session = this.session!
    const el = this.captionEl
    const finals = session.utterances.slice(-3)
    const interims = session.interims
    const interim = interims.map((u) => u.text).join("")
    const visible = !!session.meta.collapsed && session.isLive && (finals.length > 0 || !!interim)
    el.toggleClass("is-visible", visible)
    el.empty()
    if (!visible) return
    const text = el.createDiv({ cls: "ml-caption-text" }).createSpan()
    // The speaker is named where it changes, so a stretch by one person reads as one run.
    let speaker: string | undefined
    const named = (into: HTMLElement, u: Utterance) => {
      if (u.speaker && u.speaker !== speaker) speakerChip(into, session, u, false)
      speaker = u.speaker ?? speaker
    }
    finals.forEach((u, i) => {
      named(text, u)
      text.appendText(i < finals.length - 1 ? `${u.text} ` : u.text)
    })
    if (interim) {
      const live = text.createSpan({ cls: "ml-caption-interim" })
      if (finals.length) live.appendText(" ")
      for (const u of interims) {
        named(live, u)
        live.appendText(u.text)
      }
      text.createSpan({ cls: "ml-caret" })
    }
  }

  private renderFoot(): void {
    const session = this.session!
    const row = this.footRow
    row.empty()
    const files = row.createDiv({ cls: "ml-files" })
    const link = (icon: string, label: string, path: string) => {
      const a = files.createEl("button", { cls: "ml-file" })
      setIcon(a.createSpan({ cls: "ml-file-icon" }), icon)
      a.createSpan({ text: label })
      a.addEventListener("click", () => this.host.openPath(path))
    }
    link("captions", t("card.foot.raw"), session.transcriptPath)
    for (const [i, path] of session.meta.minutes.entries()) link("file-pen-line", session.meta.minutes.length > 1 ? t("card.foot.minutesN", i + 1) : t("card.foot.minutes"), path)
    const segs = session.meta.segments
    if (segs.length) {
      const fmt = segs[segs.length - 1]
      files.createSpan({ cls: "ml-audio-info", text: t("card.foot.audio", segs.length, Math.round(fmt.sampleRate / 1000), fmt.format === "ogg" ? "Opus" : "WAV") })
    }
    const ended = session.status === "ended" || session.status === "interrupted"
    const running = session.minutes.status === "running"
    const minutes = row.createEl("button", { cls: `ml-btn ml-minutes ${ended ? "is-primary" : ""}` })
    setIcon(minutes.createSpan({ cls: "ml-btn-icon" }), running ? "loader" : "file-pen-line")
    minutes.createSpan({ text: running ? t("card.foot.generating") : t("card.foot.generate") })
    minutes.toggleClass("is-spinning", running)
    minutes.disabled = session.elsewhere || running || session.utterances.length === 0
    minutes.addEventListener("click", () => inBackground(this.host.openMinutes(session)))
  }
}
