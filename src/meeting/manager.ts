import { Events } from "obsidian"
import { t } from "../i18n/index.ts"
import { providerNameIn } from "../asr/providers/registry.ts"
import { noteLang } from "./labels.ts"
import { upgradeSummaries } from "../llm/summary.ts"
import { MeetingSession, requeue, type SessionEnv } from "./session.ts"
import { META_FILE, newMeetingId, transcriptFileName, type MeetingStore } from "./store.ts"
import { localTimestamp, type MeetingMeta } from "./types.ts"

/** Owns every meeting runtime for the lifetime of the plugin, independent of rendered views. */
export class MeetingManager extends Events {
  private readonly store: MeetingStore
  private readonly env: Omit<SessionEnv, "store" | "claim" | "release" | "replace">
  private readonly folders = new Map<string, { folder: string; notePath: string }>()
  private readonly sessions = new Map<string, MeetingSession>()
  private readonly loading = new Map<string, Promise<MeetingSession | undefined>>()
  /** Names given to speakers, by meeting, as the scan found them; a loaded session knows its own. */
  private readonly names = new Map<string, string[]>()
  private ready: Promise<void> | undefined
  active: MeetingSession | undefined

  constructor(store: MeetingStore, env: Omit<SessionEnv, "store" | "claim" | "release" | "replace">) {
    super()
    this.store = store
    this.env = env
  }

  /** Indexes meeting folders and repairs meetings interrupted by a crash or quit. */
  load(): Promise<void> {
    const ready = (this.ready ??= (async () => {
      for (const { folder, meta } of await this.store.scan()) {
        // Loaded sessions own their files; never "recover" a meeting that is live in memory.
        if (this.sessions.has(meta.id)) continue
        // What another computer left unfinished it may be finishing right now.
        if (this.isMine(meta) && !(await MeetingSession.isElsewhere(this.store, meta, this.env.machine())) && (await MeetingSession.recover(this.store, meta))) await this.store.saveMeta(folder, meta)
        this.folders.set(meta.id, { folder, notePath: meta.notePath })
        if (meta.speakers?.length) this.names.set(meta.id, meta.speakers.map((s) => s.name))
      }
    })())
    // A scan that failed must not be remembered as the answer: the next call scans again.
    ready.catch(() => {
      if (this.ready === ready) this.ready = undefined
    })
    return ready
  }

  /** Whether this computer recorded the meeting last, as far as the meeting says. */
  isMine(meta: MeetingMeta): boolean {
    return !meta.machine || meta.machine === this.env.machine()
  }

  reindex(): Promise<void> {
    this.ready = undefined
    return this.load()
  }

  private sessionEnv(): SessionEnv {
    return {
      ...this.env,
      store: this.store,
      replace: (session) => this.replace(session),
      claim: (session) => {
        if (this.active && this.active !== session) return t("manager.busy", this.active.meta.title)
        this.active = session
        this.trigger("active")
        return undefined
      },
      release: (session) => {
        if (this.active !== session) return
        this.active = undefined
        this.trigger("active")
      },
    }
  }

  loaded(id: string): MeetingSession | undefined {
    return this.sessions.get(id)
  }

  /** Names given to speakers in other meetings, those that come up most first: colleagues sit in meeting after meeting. */
  namesElsewhere(id: string): string[] {
    const names = new Map(this.names)
    for (const [key, session] of this.sessions) names.set(key, (session.meta.speakers ?? []).map((s) => s.name))
    names.delete(id)
    const count = new Map<string, number>()
    for (const list of names.values()) for (const name of new Set(list)) count.set(name, (count.get(name) ?? 0) + 1)
    return [...count].sort((a, b) => b[1] - a[1]).map(([name]) => name)
  }

  fullPath(path: string): string {
    return this.store.fullPath(path)
  }

  async get(id: string): Promise<MeetingSession | undefined> {
    const existing = this.sessions.get(id)
    if (existing) return existing
    const pending = this.loading.get(id)
    if (pending) return pending
    const task = (async () => {
      await this.load()
      if (!this.folders.has(id)) await this.reindex()
      const entry = this.folders.get(id)
      if (!entry) return undefined
      const meta = await this.store.readMeta(entry.folder)
      // Nothing is recording it here, or there would be a session. Its own computer's name on it: a sync brought back a state from before
      // it was recovered. Otherwise another computer has it, also where an older version left no name.
      if (meta.machine === this.env.machine() && (await MeetingSession.recover(this.store, meta))) await this.store.saveMeta(entry.folder, meta)
      const elsewhere = ["recording", "paused", "stopping"].includes(meta.status)
      upgradeSummaries(meta)
      requeue(meta)
      const transcript = await this.store.readTranscript(this.store.path(entry.folder, transcriptFileName(meta)))
      const session = new MeetingSession(this.sessionEnv(), entry.folder, meta, transcript, elsewhere)
      session.on("change", () => this.trigger("session-change", session))
      this.sessions.set(id, session)
      // The stages of a meeting another computer recorded wait for that one, or for the user to ask for them here.
      if (this.isMine(meta) && meta.summaries.some((s) => s.status === "pending")) void session.runQueue()
      return session
    })()
    this.loading.set(id, task)
    try {
      return await task
    } finally {
      this.loading.delete(id)
    }
  }

  /** Synced files of meetings that were busy, to look at again once they are not. */
  private readonly waiting = new Set<string>()

  /**
   * A file of the vault changed. When it is a meeting's and another computer wrote it, the meeting is read again: what is in memory is
   * older, and saving it later would undo what was synced. A meeting at work here is looked at once it is done (see settle).
   */
  async refresh(path: string): Promise<void> {
    const folder = path.slice(0, path.lastIndexOf("/"))
    const session = [...this.sessions.values()].find((s) => s.folder === folder)
    if (!session) return path.endsWith(`/${META_FILE}`) ? this.followMove(folder) : undefined
    const isMeta = path === this.store.path(folder, META_FILE)
    if (!isMeta && path !== session.transcriptPath) return
    if (session === this.active || session.busy) return void this.waiting.add(path)
    // Half-synced or in conflict: it is looked at again when it next changes.
    const stamp = await this.store.metaStamp(folder)
    if (stamp === undefined) return
    const changed = isMeta ? !session.knows(stamp) : !session.saysTheSame(await this.store.readTranscript(path))
    if (session === this.active || session.busy) return void this.waiting.add(path)
    if (changed) this.replace(session)
  }

  /** A meeting.json where no loaded meeting is: another computer renamed the folder of one, when its old place is empty. */
  private async followMove(folder: string): Promise<void> {
    const meta = await this.store.readMeta(folder).catch(() => undefined)
    const session = meta && this.sessions.get(meta.id)
    if (!session || (await this.store.metaStamp(session.folder)) !== undefined) return
    if (session === this.active || session.busy) return void this.waiting.add(this.store.path(folder, META_FILE))
    this.replace(session, folder)
  }

  /** Looks again at what changed while its meeting was busy. */
  settle(): void {
    const paths = [...this.waiting]
    this.waiting.clear()
    for (const path of paths) void this.refresh(path).catch((error) => console.error("[meeting-live]", error))
  }

  /** Lets go of a session whose meeting has a newer state on disk; "replaced" tells the cards, which read it. */
  private replace(session: MeetingSession, folder = session.folder): void {
    if (this.sessions.get(session.id) !== session) return
    this.folders.set(session.id, { folder, notePath: session.meta.notePath })
    session.retire()
    this.sessions.delete(session.id)
    this.trigger("replaced", session.id)
  }

  async create(title: string, notePath: string): Promise<MeetingSession> {
    await this.load()
    const now = new Date()
    const meta: MeetingMeta = {
      version: 1,
      id: newMeetingId(),
      title,
      notePath,
      createdAt: localTimestamp(now),
      updatedAt: now.toISOString(),
      status: "idle",
      segments: [],
      gaps: [],
      summaries: [],
      lastCutoffMs: 0,
      asrLogIds: [],
      minutes: [],
      // A new meeting starts folded; it expands on click.
      collapsed: true,
    }
    const lang = noteLang(this.env.settings())
    const folder = await this.store.create(meta, providerNameIn(this.env.asr().id, lang), lang)
    this.folders.set(meta.id, { folder, notePath })
    const session = await this.get(meta.id)
    if (!session) throw new Error(t("manager.createFailed"))
    return session
  }

  async handleRename(oldPath: string, newPath: string): Promise<void> {
    await this.load()
    for (const [id, entry] of this.folders) {
      if (entry.notePath !== oldPath) continue
      entry.notePath = newPath
      const session = await this.get(id)
      await session?.setNotePath(newPath)
    }
  }

  /** Ends the live meeting once its block is gone from its note: no card is left to stop it, and it would block every other meeting. */
  async endIfDetached(path: string): Promise<MeetingSession | undefined> {
    const session = this.active
    if (!session || session.meta.notePath !== path || session.status === "stopping") return undefined
    const adapter = this.store.app.vault.adapter
    const content = (await adapter.exists(path)) ? await adapter.read(path) : ""
    if (this.active !== session || new RegExp(`^\\s*id\\s*:\\s*${session.id}\\s*$`, "m").test(content)) return undefined
    await session.stop()
    return session
  }

  shutdown(): void {
    for (const session of this.sessions.values()) session.shutdown()
  }
}
