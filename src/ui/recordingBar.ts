import { Notice, setIcon, TFile, type App, type WorkspaceLeaf } from "obsidian"
import { inBackground } from "../background.ts"
import { t } from "../i18n/index.ts"
import type { MeetingSession } from "../meeting/session.ts"
import { formatClock } from "../meeting/types.ts"

/** Tells once per meeting that it goes on recording after its note went out of sight; going back and forth between notes is no news. */
export class SightWatch {
  private seen: MeetingSession | undefined
  private readonly told = new WeakSet<MeetingSession>()

  /** Whether to tell now. A note that was never on screen during the recording has not been closed. */
  update(session: MeetingSession | undefined, shown: boolean): boolean {
    if (!session) return false
    if (shown) this.seen = session
    if (session.status !== "recording" || shown || this.seen !== session || this.told.has(session)) return false
    this.told.add(session)
    return true
  }
}

/** The line of a meeting's block in its note, to scroll to. */
export function blockLine(content: string, id: string): number {
  const at = content.split("\n").findIndex((line) => new RegExp(`^\\s*id\\s*:\\s*${id}\\s*$`).test(line))
  return Math.max(0, at - 1)
}

export interface RecordingBarHost {
  active(): MeetingSession | undefined
  /** Goes on recording, after asking about the services if they are new. */
  resume(session: MeetingSession): Promise<unknown>
}

/**
 * The meeting being recorded, in Obsidian's status bar, with what it takes to pause and end it: its card may be in a note that was closed
 * long ago. The elements stay while the clock runs, since a click on one that is replaced between press and release would be lost.
 */
export class RecordingBar {
  private readonly app: App
  private readonly el: HTMLElement
  private readonly host: RecordingBarHost
  private readonly label: HTMLElement
  private readonly toggle: HTMLElement
  private readonly stop: HTMLElement
  private readonly sight = new SightWatch()
  private shownStatus = ""
  private reminder: Notice | undefined
  /** Buttons whose action still runs: a pause can take a minute to send what is left, and pressing again would do it twice. */
  private readonly busy = new Set<HTMLElement>()
  private disposed = false

  constructor(app: App, el: HTMLElement, host: RecordingBarHost) {
    this.app = app
    this.el = el
    this.host = host
    el.addClass("ml-statusbar", "ml-recbar")
    this.label = this.button("ml-recbar-label", t("status.openNote"), (s) => this.openNote(s))
    this.toggle = this.button("ml-recbar-btn", "", (s) => (s.status === "recording" ? s.pause() : this.host.resume(s)))
    this.stop = this.button("ml-recbar-btn ml-recbar-stop", t("status.stop"), (s) => this.end(s))
    setIcon(this.stop, "square")
  }

  /** After the plugin is unloaded its sessions are no longer the ones in charge, so nothing left on screen may act on them. */
  dispose(): void {
    this.disposed = true
    this.reminder?.hide()
  }

  private async once(button: HTMLElement, action: () => Promise<unknown>): Promise<void> {
    if (this.disposed || this.busy.has(button)) return
    this.busy.add(button)
    button.toggleClass("is-busy", true)
    try {
      await action()
    } finally {
      this.busy.delete(button)
      button.toggleClass("is-busy", false)
    }
  }

  private button(cls: string, label: string, action: (session: MeetingSession) => Promise<unknown>): HTMLElement {
    const el = this.el.createEl("button", { cls, attr: { "aria-label": label, "data-tooltip-position": "top" } })
    el.addEventListener("click", () => {
      const session = this.host.active()
      if (session) inBackground(this.once(el, () => action(session)))
    })
    return el
  }

  render(): void {
    const session = this.host.active()
    const status = session?.status ?? ""
    if (status !== "recording") this.reminder?.hide()
    // Between the press of the record button and the first sound there is nothing to pause or end yet.
    const on = status === "recording" || status === "paused" || status === "stopping"
    this.el.toggleClass("is-active", on)
    if (!session || !on) return void (this.shownStatus = "")
    const text = `${t(`status.${status}`)} ${formatClock(session.durationMs)} · ${session.meta.title}`
    this.label.setText(text)
    this.label.setAttr("aria-label", `${text} · ${t("status.openNote")}`)
    if (status === this.shownStatus) return
    this.shownStatus = status
    // The microphone may take a while to open: only now does the recording count, and the note may be closed already.
    if (status === "recording") this.checkSight()
    this.el.dataset.status = status
    this.toggle.toggle(status !== "stopping")
    this.stop.toggle(status !== "stopping")
    setIcon(this.toggle, status === "recording" ? "pause" : "mic")
    this.toggle.setAttr("aria-label", t(status === "recording" ? "status.pause" : "status.resume"))
  }

  /** To be called when notes were opened, closed or switched. */
  checkSight(): void {
    const session = this.host.active()
    if (!session) return
    const shown = !!this.leafOf(session.meta.notePath)
    if (shown) this.reminder?.hide()
    if (this.sight.update(session, shown)) this.remind(session)
  }

  private remind(session: MeetingSession): void {
    // The notice may outlast the meeting: ended from the status bar meanwhile, there is nothing to end again.
    this.reminder = this.notify(t("status.stillRecording", session.meta.title), session, 12_000, [t("status.stop"), () => this.once(this.stop, async () => this.host.active() === session && this.end(session))])
  }

  /** Ends the meeting and says so: its card, which would show it, may not be on screen. */
  private async end(session: MeetingSession): Promise<void> {
    await session.stop()
    this.notify(t("status.ended", session.meta.title, formatClock(session.durationMs)), session, 8000)
  }

  private notify(text: string, session: MeetingSession, ms: number, ...actions: [string, () => Promise<unknown>][]): Notice {
    const content = createFragment((el) => {
      el.createDiv({ text })
      const buttons = el.createDiv({ cls: "ml-notice-buttons" })
      for (const [label, action] of [...actions, [t("status.openNote"), () => this.openNote(session)] as const])
        buttons.createEl("button", { text: label }).addEventListener("click", () => inBackground(action()))
    })
    return new Notice(content, ms)
  }

  private leafOf(path: string): WorkspaceLeaf | undefined {
    let found: WorkspaceLeaf | undefined
    this.app.workspace.iterateAllLeaves((leaf) => {
      const { type, state } = leaf.getViewState()
      if (type === "markdown" && state?.file === path) found ??= leaf
    })
    return found
  }

  /** Shows the meeting's card: in the tab that has the note, else in a new one, so that the note being read stays where it is. */
  private async openNote(session: MeetingSession): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(session.meta.notePath)
    if (!(file instanceof TFile)) throw new Error(t("notice.fileMissing", session.meta.notePath))
    const eState = { scroll: blockLine(await this.app.vault.cachedRead(file), session.id) }
    const { workspace } = this.app
    const leaf = this.leafOf(file.path) ?? workspace.getLeaf(workspace.getMostRecentLeaf()?.view.getViewType() === "empty" ? false : "tab")
    if (leaf.getViewState().state?.file !== file.path) await leaf.openFile(file)
    await workspace.revealLeaf(leaf)
    workspace.setActiveLeaf(leaf, { focus: true })
    leaf.setEphemeralState(eState)
  }
}
