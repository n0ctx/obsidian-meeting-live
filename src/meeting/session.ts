import { Events } from "obsidian"
import { t, tr, type Lang } from "../i18n/index.ts"
import { AudioCapture } from "../audio/capture.ts"
import { AsrResampler } from "../audio/pcm.ts"
import { SegmentRecorder, opusSupported, repairSegment } from "../audio/recorder.ts"
import { addsToTyped, asrContextFor, type AsrContext } from "../asr/context.ts"
import { applyCorrections, correctionTables, type Correction } from "../asr/corrections.ts"
import { learnCorrections } from "../asr/learn.ts"
import type { ResolvedLive } from "../asr/providers/registry.ts"
import { extractVocabulary, type NoteVocabulary } from "../asr/vocabulary.ts"
import type { AsrConnect } from "../asr/contract.ts"
import { AsrStreamer, type AsrState } from "../asr/streamer.ts"
import { metered, type LlmClient } from "../llm/client.ts"
import { writeMinutes } from "../llm/contextGuard.ts"
import { acceptFixes, buildCorrectionMessages, correctionTerms, noTerms, parseFixes } from "../llm/correction.ts"
import { acceptPolish, buildPolishMessages, parsePolish } from "../llm/polish.ts"
import { MIN_VOICE_LINES, acceptGuesses, buildGuessMessages, guessBudget, parseGuesses, pickLines } from "../llm/speakerGuess.ts"
import { MAX_TOPICS, boardMarkdown, buildArrangeMessages, buildJoinMessages, buildSummaryMessages, overviewMarkdown, parseArrangement, parseJoins, parseSummary, recheckFigures, summaryMarkdown, tooManyTopics, unverifiedNumbers, type LineAnchor } from "../llm/summary.ts"
import type { MeetingLiveSettings } from "../settings.ts"
import { dueCutoff, uncovered } from "./schedule.ts"
import { placeCardHeading, placeSummary, rewordedTodos } from "./noteSummary.ts"
import { noteLang } from "./labels.ts"
import { findMoment, pastedAt, type Moment } from "./moments.ts"
import { ownText, trackTyping, typedAt, type TypedRun } from "./noteTimes.ts"
import { nameAt, nameContent, nameSpeakers, namedText, namesWithin, stretchOf, stretchStarts, voicesOf, withLegend, withNames, type Voice } from "./speakerNames.ts"
import { acceptArrangement, isTopicStage, joinTopics, topicBoard, topicPieces, type BoardTopic } from "./topics.ts"
import { meetingFile, movedPath, noteName, transcriptFileName, type MeetingStore } from "./store.ts"
import { audioLine, blockId, gapLine, linkTranscript, parseTranscript, retextTranscript, utteranceLine } from "./transcriptFormat.ts"
import { formatClock, formatDate, formatDateTime, totalDuration, type AudioFormat, type AudioSegment, type MeetingMeta, type SpeakerGuess, type SpeakerName, type SummaryPoint, type SummaryRecord, type TranscriptGap, type UsageKind, type Utterance } from "./types.ts"

export interface SessionEnv {
  store: MeetingStore
  settings: () => MeetingLiveSettings
  /** The live recognizer under the current settings; asked afresh for every recording run. `context` is read when it resolves. */
  asr: (context?: () => AsrContext | undefined) => ResolvedLive
  /**
   * Whether the meeting's speech context (the background and the note's names) may go to the live recognizer, asking the user if they
   * have not said. False when declined, which still records: the typed hotwords go, as always.
   */
  asrContextConsent: () => Promise<boolean>
  /**
   * Whether the speech context may go to the live recognizer as it is configured now, without asking. Read whenever the recognizer
   * is resolved, so a retry through another host sends only the typed hotwords until that host is agreed to.
   */
  asrContextConsented: () => boolean
  /** Whether the user has agreed to live audio going where it would go as configured now; the settings may have changed since the run began. */
  asrConsented: () => boolean
  llm: () => LlmClient
  /**
   * Whether the user has agreed to send text to the model service as it is configured now. The host may have changed since the
   * meeting was recorded, so a meeting that is not recording must not send anything until they agree again.
   */
  llmConsented: () => boolean
  /** This computer, as machine.ts names it. */
  machine: () => string
  /** The input device to record from; "" is the system's default. */
  microphone: () => Promise<string>
  /** Another computer's newer state is on disk, or this session was taken over: it is read again in this one's place. */
  replace: (session: MeetingSession) => void
  /** Ensures only one meeting records at a time; returns an error message if blocked. */
  claim: (session: MeetingSession) => string | undefined
  release: (session: MeetingSession) => void
}

/** What remembering a correction did. */
export interface Remembered {
  /** Sentences already written that were corrected. */
  changed: number
  /** When the recognizer starts to favour the corrected words: from the next sentences on, when it next connects, or not at all. */
  recognizer: "now" | "next" | "never"
  /** Forgets the correction and gives the sentences it changed their text back. */
  undo: () => void
}

export type SaveState = "saved" | "saving" | "error"
export type GuessState = { status: "idle" } | { status: "running" } | { status: "error"; message: string }
export type MinutesState = { status: "idle" } | { status: "running" } | { status: "error"; message: string }

const LIVE: ReadonlySet<string> = new Set(["recording", "paused", "stopping"])
const LEVEL_HISTORY = 256
const SUMMARY_RETRY_MS = [5000, 20000]
const MAX_SUMMARY_ATTEMPTS = 3
/** Lines sent to be tidied in one request: a five-minute stage is usually 40 to 80. */
const POLISH_LINES = 120
const SAVE_DEBOUNCE_MS = 2000
/** How long a stage waits for a reply: long enough for a model told to think its most, but the stages after it wait as well. */
const STAGE_LIMIT_MS = 10 * 60_000
/** How long the note must stay unchanged before its names and pairs are read again, so typing does not re-read on every key. */
const NOTE_SETTLE_MS = 1500

/** Summaries that were being written when their meeting was saved are to be written still. */
export function requeue(meta: MeetingMeta): boolean {
  const cut = meta.summaries.filter((s) => s.status === "running")
  for (const s of cut) s.status = "pending"
  return cut.length > 0
}

const basename = (path: string) => path.split("/").pop()!.replace(/\.md$/, "")

/**
 * Runtime of one meeting. Lives in the plugin, not in any rendered card, so re-rendering,
 * switching notes or changing view mode never interrupts recording or recognition.
 */
export class MeetingSession extends Events {
  folder: string
  meta: MeetingMeta
  utterances: Utterance[] = []
  interims: Utterance[] = []
  asrState: AsrState = "idle"
  asrDetail: string | undefined
  /** The live recognizer delivers text after a pause, not word by word. */
  asrAfterPause = false
  /** The recognizer resolved for the current or latest run. */
  private asrRun: ResolvedLive | undefined
  saveState: SaveState = "saved"
  savedAt = Date.now()
  minutes: MinutesState = { status: "idle" }
  arranging = false
  /** Gives up on the request that joins topics, while one is running. */
  private cutJoin?: () => void
  /** Asking the model who is speaking. */
  guessing: GuessState = { status: "idle" }
  error: string | undefined
  deviceLabel = ""
  /** Recent input levels (0–1, perceptual), newest at levelCursor - 1. */
  readonly levels = new Float32Array(LEVEL_HISTORY)
  levelCursor = 0

  /**
   * Another computer that shares the vault is recording this meeting, or was when it last synced. It is only shown here: whatever this
   * computer wrote would meet what the other one writes. Its state reads as interrupted until it is taken over (see takeOver).
   */
  elsewhere = false
  private retired = false
  /** A line of the transcript is open for editing in a card. */
  editing = false
  private readonly known = new Set<string>()
  /** Stages and minutes written through this session, which outlive it when another computer changed the meeting meanwhile. */
  private readonly made = { stages: new Set<SummaryRecord>(), minutes: new Set<string>() }

  private readonly env: SessionEnv
  private capture: AudioCapture | undefined
  private recorder: SegmentRecorder | undefined
  private resampler: AsrResampler | undefined
  private asr: AsrStreamer | undefined
  private liveSegment: AudioSegment | undefined
  private liveFrames = 0
  private ticker: number | undefined
  private io: Promise<unknown> = Promise.resolve()
  private saveTimer: number | undefined
  private queueRunning = false
  private runGapStart = 0
  private transition: Promise<void> | undefined
  /** What the note marked as names and the pairs it holds, read before each run and again after the note is edited. */
  private vocabulary: NoteVocabulary | undefined
  private unwatchNote: (() => void) | undefined
  private noteTimer: number | undefined
  /** Reads of the note for when it was written, one after the other. */
  private tracking: Promise<void> = Promise.resolve()
  /** The typing times laid over the note as it was last looked up, since every rest of the cursor asks. */
  private laid: { typed: TypedRun[]; text: string; runs: TypedRun[] } | undefined
  /** The note's pairs the transcript was last corrected with, so an edit that leaves them as they were rewrites nothing. */
  private appliedPairs = ""
  /** Names speakers had before they were renamed, for finding ticked to-dos worded with them. */
  /** The names the note is worded with, as far as this session knows. */
  private publishedNames: SpeakerName[] | undefined

  constructor(env: SessionEnv, folder: string, meta: MeetingMeta, transcript: string, elsewhere = false) {
    super()
    this.elsewhere = elsewhere
    this.known.add(meta.updatedAt)
    if (elsewhere) meta.status = "interrupted"
    this.env = env
    this.folder = folder
    this.meta = meta
    this.publishedNames = meta.speakers
    this.utterances = parseTranscript(transcript)
  }

  get id(): string {
    return this.meta.id
  }

  get status() {
    return this.meta.status
  }

  get isLive(): boolean {
    return LIVE.has(this.meta.status)
  }

  /** Work is under way whose outcome is not saved yet. */
  get busy(): boolean {
    return this.isLive || this.editing || !!this.transition || this.queueRunning || this.arranging || this.saveTimer !== undefined || this.saveState === "saving" || this.minutes.status === "running" || this.guessing.status === "running"
  }

  get durationMs(): number {
    return totalDuration(this.meta)
  }

  get transcriptPath(): string {
    return this.env.store.path(this.folder, transcriptFileName(this.meta))
  }

  /** The model client whose requests add to this meeting's usage of `kind`. */
  private llmFor(kind: UsageKind): LlmClient {
    return metered(this.env.llm(), (usage) => {
      const totals = (this.meta.usage ??= {})
      const sum = (totals[kind] ??= { requests: 0, input: 0, cached: 0, output: 0, reasoning: 0 })
      sum.requests++
      sum.input += usage.input
      sum.cached += usage.cached
      sum.output += usage.output
      sum.reasoning += usage.reasoning
      this.markDirty()
    })
  }

  /** Lines of this meeting the model has tidied or corrected so far. */
  get cleanedLines(): number {
    return Object.keys(this.meta.recognized ?? {}).length
  }

  get llmProblem(): string | undefined {
    return this.env.llm().problem
  }

  get llmConsented(): boolean {
    return this.env.llmConsented()
  }

  /** Language of what this meeting writes into notes and files, under the current settings. */
  get noteLang(): Lang {
    return noteLang(this.env.settings())
  }

  get summaryIntervalMs(): number {
    return this.env.settings().summaryIntervalMin * 60_000
  }

  /** Milliseconds of meeting time until the next automatic summary window closes. */
  get nextSummaryInMs(): number {
    return this.meta.lastCutoffMs + this.summaryIntervalMs - this.durationMs
  }

  /** Display name of the recognizer of the current or latest run. */
  get asrName(): string {
    return this.asrRun?.name ?? ""
  }

  get asrBacklogMs(): number {
    return this.asr?.backlogMs ?? 0
  }

  resourceUrl(path: string): string {
    return this.env.store.resourceUrl(path)
  }

  private emitChange(): void {
    this.trigger("change")
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Makes a meeting another computer was recording this one's: the user says that recording is over. What is on disk counts, which a
   * sync may just have renewed, and the meeting is read from there again. Audio is left alone: here it may be a part of what there is.
   */
  async takeOver(): Promise<void> {
    if (!this.elsewhere || this.retired) return
    const meta = await this.env.store.readMeta(this.folder)
    if (LIVE.has(meta.status)) {
      await MeetingSession.recover(this.env.store, meta, false)
      meta.machine = this.env.machine()
      meta.updatedAt = new Date().toISOString()
      await this.env.store.saveMeta(this.folder, meta)
    }
    this.env.replace(this)
  }

  /** Nothing may be changed through this session: another computer has the meeting, or a newer state of it took this one's place. */
  get readOnly(): boolean {
    return this.elsewhere || this.retired
  }

  /** A newer state read from disk takes this session's place; whoever still holds it can change nothing any more. */
  retire(): void {
    this.retired = true
    this.shutdown()
  }

  /** Whether a state of the meeting on disk is one this session has read or written itself. */
  knows(updatedAt: string): boolean {
    return this.known.has(updatedAt)
  }

  /** Whether the transcript as it is on disk says what this session has in memory. */
  saysTheSame(transcript: string): boolean {
    const plain = (list: Utterance[]) => JSON.stringify(list.map((u) => [blockId(u), u.speaker, u.text]))
    return plain(parseTranscript(transcript)) === plain(parseTranscript(this.utterances.map((u) => utteranceLine(u)).join("")))
  }

  /** Before something starts or ends here: a newer state on disk comes first, and the user decides again with that in view. */
  private async assertCurrent(): Promise<void> {
    const onDisk = await this.env.store.metaStamp(this.folder)
    if (onDisk === undefined || this.known.has(onDisk)) return
    this.env.release(this)
    this.env.replace(this)
    throw new Error(t("session.replaced"))
  }

  /** Gives way to the state another computer left on disk, adding what the model wrote here meanwhile: it took time and was paid for. */
  private async handOver(): Promise<void> {
    const meta = await this.env.store.readMeta(this.folder)
    const minutes = [...this.made.minutes].filter((path) => !meta.minutes.includes(path))
    meta.minutes.push(...minutes)
    let added = minutes.length
    for (const stage of this.made.stages) {
      const at = meta.summaries.findIndex((s) => s.startMs === stage.startMs && s.endMs === stage.endMs)
      if (at >= 0 && meta.summaries[at].status !== "done") meta.summaries[at] = { ...structuredClone(stage), index: meta.summaries[at].index }
      else if (at < 0 && !meta.summaries.some((s) => s.index === stage.index)) meta.summaries.push(structuredClone(stage))
      else continue
      added++
    }
    if (added) await this.env.store.saveMeta(this.folder, { ...meta, updatedAt: new Date().toISOString() })
    this.env.replace(this)
  }

  private assertHere(): void {
    if (this.retired) throw new Error(t("session.replaced"))
    if (this.elsewhere) throw new Error(t("session.elsewhere"))
  }

  start(): Promise<void> {
    // The recording a pause just ended may still be sending its backlog; a resume must not wait for that, since nothing is recorded meanwhile.
    if (this.meta.status === "paused") this.asr?.interruptFlush()
    return this.serialize(() => this.doStart())
  }

  pause(): Promise<void> {
    return this.serialize(async () => {
      if (this.meta.status !== "recording") return
      await this.endRun("paused")
    })
  }

  stop(): Promise<void> {
    return this.serialize(async () => {
      this.assertHere()
      if (this.meta.status !== "recording") await this.assertCurrent()
      if (this.meta.status === "recording") await this.endRun("stopping")
      else if (!["paused", "interrupted", "stopping"].includes(this.meta.status)) return
      this.env.release(this)
      this.stopWatchingNote()
      this.enqueueSummary(this.durationMs, "final")
      this.meta.status = "ended"
      // What was recorded here counts, whatever another computer made of the meeting meanwhile.
      await this.saveNow(true)
      this.emitChange()
      // The last stage's run arranges the topics; without one (nothing was said since the stage before) they still are to be.
      void this.runQueue()
      // Goes with the summaries: whoever turned those off does not expect the model to be asked anything on its own.
      if (this.env.settings().autoSummary) void this.guessSpeakers().catch((error) => console.warn("[meeting-live] working out who spoke failed", error))
      void this.syncName()
    })
  }

  private async serialize(action: () => Promise<void>): Promise<void> {
    while (this.transition) await this.transition
    this.transition = action().finally(() => (this.transition = undefined))
    return this.transition
  }

  private async doStart(): Promise<void> {
    this.assertHere()
    if (this.meta.status === "recording" || this.meta.status === "stopping") return
    await this.assertCurrent()
    const blocked = this.env.claim(this)
    if (blocked) throw new Error(blocked)
    const settings = this.env.settings()
    // Read before resolving: the recognizer fixes its context when it connects, and a pause and resume reads the note again.
    this.vocabulary = await this.readVocabulary()
    // Asked only when there is more than the typed hotwords; the answer is read back through asrContextConsented when resolving.
    if (addsToTyped(settings, this.vocabulary) && !this.env.asrContextConsented()) await this.env.asrContextConsent().catch(() => false)
    const asr = this.env.asr(() => this.asrContext())
    this.asrRun = asr
    this.error = undefined
    let capture: AudioCapture | undefined
    try {
      capture = await AudioCapture.open(
        { deviceId: await this.env.microphone(), voiceProcessing: settings.voiceProcessing },
        (channels) => this.onFrames(channels),
        () => void this.onDeviceLost(),
      )
      const format: AudioFormat = settings.audioFormat === "ogg" && (await opusSupported(capture.sampleRate, capture.channels)) ? "ogg" : "wav"
      await this.openSegment(capture, format)
    } catch (error) {
      await capture?.close()
      if (this.meta.status !== "paused") this.env.release(this)
      this.error = (error as Error).message
      this.emitChange()
      throw error
    }
    this.capture = capture
    this.deviceLabel = capture.deviceLabel
    this.resampler = new AsrResampler(capture.sampleRate)
    this.startAsr(asr)
    this.meta.status = "recording"
    this.meta.machine = this.env.machine()
    this.ticker = window.setInterval(() => this.onTick(), 1000)
    this.watchNote()
    void this.applyNotePairs()
    await this.saveNow()
    this.emitChange()
  }

  private async openSegment(capture: AudioCapture, format: AudioFormat): Promise<void> {
    const path = await this.env.store.audioFile(this.folder, this.meta.name, this.meta.segments.length + 1, format, this.noteLang)
    this.recorder = await SegmentRecorder.create(this.env.store.fullPath(path), format, capture.sampleRate, capture.channels, (error) => this.onRecorderError(error))
    this.liveFrames = 0
    this.liveSegment = { file: path, format, startMs: this.durationMs, durationMs: 0, startedAt: new Date().toISOString(), sampleRate: capture.sampleRate, channels: capture.channels }
    if (this.asrRun?.connect) this.liveSegment.asrProvider = this.asrRun.id
    this.meta.segments.push(this.liveSegment)
    void this.writeIo(() => this.env.store.appendTranscript(this.transcriptPath, audioLine(path)))
  }

  /** Starts recognition with the recognizer resolved for this run, so settings changed between runs apply to the next one. */
  private startAsr(resolved: ResolvedLive): void {
    this.asrAfterPause = resolved.afterPause === true
    this.asrDetail = resolved.problem
    const connect = resolved.connect ? this.watchActivity(resolved.connect) : null
    if (!this.asr) {
      this.asr = new AsrStreamer({
        onFinal: (u) => this.onFinal(u),
        onInterim: (list) => {
          this.interims = list
          this.trigger("interim")
        },
        onGap: (gap) => this.onGap(gap),
        onState: (state, detail) => {
          this.asrState = state
          this.asrDetail = detail ?? (state === "disabled" ? this.asrRun?.problem : undefined)
          this.emitChange()
        },
        onLogId: (id) => {
          this.meta.asrLogIds = [...this.meta.asrLogIds.slice(-49), id]
        },
        onConnected: (fromMs) => {
          if (this.asrRun?.speakers) this.meta.voiceStarts = [...new Set([...(this.meta.voiceStarts ?? []), Math.floor(fromMs)])]
        },
      })
      this.asr.restore(this.utterances)
    }
    this.runGapStart = this.meta.gaps.length
    this.asr.begin(this.durationMs, connect, resolved.pacing)
    this.asrState = this.asr.currentState
  }

  /** Stops capture and closes the run; status becomes paused, or stopping for a full stop. */
  private async endRun(next: "paused" | "stopping"): Promise<void> {
    this.meta.status = next
    this.emitChange()
    if (this.ticker) window.clearInterval(this.ticker)
    this.ticker = undefined
    const capture = this.capture
    const recorder = this.recorder
    this.capture = undefined
    this.recorder = undefined
    // A device that will not release must not keep the file from being closed or recognition from ending: the card says what failed.
    await capture?.close().catch((error: Error) => (this.error = error.message))
    await recorder?.close().catch((error: Error) => (this.error = t("recorder.write", error.message)))
    this.liveSegment = undefined
    await this.asr?.end()
    this.levels.fill(0)
    for (const gap of this.meta.gaps.slice(this.runGapStart)) void this.writeIo(() => this.env.store.appendTranscript(this.transcriptPath, gapLine(gap, this.noteLang)))
    await this.saveNow()
    this.emitChange()
  }

  private onFrames(channels: Float32Array[]): void {
    if (this.meta.status !== "recording" || !this.liveSegment || !this.capture) return
    const frames = channels[0]?.length ?? 0
    try {
      this.recorder?.write(channels)
    } catch (error) {
      this.onRecorderError(error as Error)
    }
    if (this.resampler) this.asr?.push(this.resampler.process(channels))
    this.liveFrames += frames
    this.liveSegment.durationMs = (this.liveFrames / this.capture.sampleRate) * 1000
    let sum = 0
    for (const channel of channels) for (let i = 0; i < frames; i++) sum += channel[i] * channel[i]
    const rms = Math.sqrt(sum / Math.max(1, frames * channels.length))
    const db = 20 * Math.log10(Math.max(rms, 1e-5))
    this.levels[this.levelCursor % LEVEL_HISTORY] = Math.max(0, Math.min(1, (db + 60) / 54))
    this.levelCursor++
  }

  private async onDeviceLost(): Promise<void> {
    if (this.meta.status !== "recording") return
    this.error = t("session.micLost")
    await this.pause()
  }

  /** An encoder or disk failure must not lose audio: continue in a fresh WAV segment. */
  private onRecorderError(error: Error): void {
    console.error("[meeting-live]", error)
    if (this.meta.status !== "recording" || !this.capture) return
    const broken = this.recorder
    this.recorder = undefined
    const capture = this.capture
    this.error = t("session.wavFallback", error.message)
    void (async () => {
      await broken?.close().catch(() => undefined)
      if (this.liveSegment) this.liveSegment = undefined
      try {
        if (this.meta.status === "recording") await this.openSegment(capture, "wav")
      } catch (e) {
        // No new file to continue in (disk full, folder gone): frames are dropped from here on, so the status must not keep saying Recording.
        await this.pause()
        this.error = t("recorder.write", (e as Error).message)
      }
      this.emitChange()
    })()
  }

  private onTick(): void {
    const settings = this.env.settings()
    if (settings.autoSummary && !this.llmProblem && this.asr) {
      const cutoff = dueCutoff(this.durationMs, this.meta.lastCutoffMs, this.summaryIntervalMs, this.asr.deliveredMs, this.asrState === "live")
      if (cutoff !== undefined) this.enqueueSummary(cutoff, "auto")
    }
    this.markDirty()
    this.trigger("tick")
  }

  /**
   * "Retry now" for a failed or waiting recognizer. The recognizer is resolved afresh, as `doStart` does, so a key corrected after a
   * fatal error applies without pausing; the buffered audio and the finals carry over. Settings that no longer resolve to a
   * recognizer leave the old connector in place and show why.
   */
  retryAsr(): void {
    if (!this.asr) return
    const resolved = this.env.asr(() => this.asrContext())
    if (!resolved.connect) {
      this.asrDetail = resolved.problem
      this.emitChange()
      return
    }
    if (!this.asr.retryNow(resolved.connect ? this.watchActivity(resolved.connect) : resolved.connect, resolved.pacing)) return
    this.asrRun = resolved
    this.asrAfterPause = resolved.afterPause === true
    // A stretch of audio is tagged with the provider it is sent to, which may be another one from here on.
    if (this.liveSegment) this.liveSegment.asrProvider = resolved.id
  }

  // ---------------------------------------------------------------- speech context and corrections

  /** The card reads `activity` on a result; the streamer does not, so a slow request can say it is still working. */
  private watchActivity(connect: AsrConnect): AsrConnect {
    return (handlers) =>
      connect({
        ...handlers,
        onResult: (update, last) => {
          if (update.activity !== undefined) {
            this.asrDetail = update.activity || undefined
            this.emitChange()
          }
          handlers.onResult(update, last)
        },
      })
  }

  /** What the recognizer is told for this meeting: the remembered words, the typed hotwords, and the note's names and the scene when the user agreed. */
  asrContext(): AsrContext {
    return this.contextWith(this.env.asrContextConsented())
  }

  private contextWith(note: boolean): AsrContext {
    // The latest first: the front of the list counts most.
    const learned = (this.meta.learned ?? []).map((pair) => pair.to).reverse()
    return asrContextFor(this.env.settings(), this.vocabulary, note, learned)
  }

  /** The note's names and pairs. A note that cannot be read leaves what was read before (none at first): recording goes on regardless. */
  private async readVocabulary(): Promise<NoteVocabulary | undefined> {
    try {
      const note = await this.env.store.readNote(this.meta.notePath)
      return extractVocabulary(note, basename(this.meta.notePath), { ignoreLinksUnder: [this.env.settings().folder] })
    } catch (error) {
      console.warn("[meeting-live] could not read the meeting note for its names", error)
      return this.vocabulary
    }
  }

  /** The settings' table, then this meeting's own pairs: the note's, and those remembered from edits. */
  private correctionTables(): Correction[][] {
    return correctionTables(this.env.settings().corrections, this.vocabulary?.corrections ?? [], this.meta.learned)
  }

  /** While the meeting is live, an edit of its note is read once the typing settles: new names for the next run, new pairs at once. */
  private watchNote(): void {
    if (this.unwatchNote) return
    void this.trackNote(null)
    this.unwatchNote = this.env.store.onNoteModified((path) => {
      if (path !== this.meta.notePath) return
      // At once, not when the typing settles: someone taking notes may not pause for minutes. During a pause it is where the meeting
      // stands, since that is when people write down what was said last.
      void this.trackNote(Math.round(this.durationMs))
      if (this.noteTimer) window.clearTimeout(this.noteTimer)
      this.noteTimer = window.setTimeout(() => void this.noteEdited(), NOTE_SETTLE_MS)
    })
  }

  /** Notes what the user has written since the note was last looked at as typed at `atMs`; null when it was there before. */
  private trackNote(atMs: number | null): Promise<void> {
    return (this.tracking = this.tracking.then(async () => {
      try {
        const before = this.meta.typed ?? []
        const note = await this.env.store.readNote(this.meta.notePath)
        // A note that is not there (moved, not synced yet) reads as empty; its times are kept for when it is back.
        if (!note) return
        const typed = trackTyping(before, ownText(note).text, atMs)
        if (typed === before) return
        this.meta.typed = typed
        this.markDirty()
      } catch (error) {
        console.warn("[meeting-live] could not read the meeting note for when it was written", error)
      }
    }))
  }

  /**
   * The moment of this meeting that the text between two offsets of the note is about: by its words, and by when it was written where
   * that is known. Undefined when the text is not the user's own, or nothing that was said resembles it.
   */
  momentOf(note: string, from: number, to: number): Moment | undefined {
    const own = ownText(note)
    const [start, end] = [own.at(from), own.at(to)]
    if (start === undefined || end === undefined) return undefined
    const text = own.text.slice(start, end)
    // What was typed since the last look (after the meeting, or on another computer) has no time.
    const { typed } = this.meta
    if (typed && (this.laid?.typed !== typed || this.laid.text !== own.text)) this.laid = { typed, text: own.text, runs: trackTyping(typed, own.text, null) }
    const at = typed && typedAt(this.laid!.runs, start, end)
    return findMoment(text, this.utterances, at ?? pastedAt(text, this.meta.segments))
  }

  /** Whether the audio at a position is on this computer: a vault may be synced without its recordings. */
  async hasAudio(atMs: number): Promise<boolean> {
    const segments = this.meta.segments.filter((s) => s.durationMs > 0)
    const segment = segments.find((s) => atMs < s.startMs + s.durationMs) ?? segments[segments.length - 1]
    return !!segment && this.env.store.exists(segment.file)
  }

  private stopWatchingNote(): void {
    this.unwatchNote?.()
    this.unwatchNote = undefined
    if (this.noteTimer) window.clearTimeout(this.noteTimer)
    this.noteTimer = undefined
  }

  /**
   * Reads the note again. The plugin's own writes into the note (the summary region, the card heading) are outside what is read, so
   * they leave the names and pairs as they were, and nothing is rewritten for them.
   */
  private async noteEdited(): Promise<void> {
    this.noteTimer = undefined
    this.vocabulary = await this.readVocabulary()
    await this.applyNotePairs()
  }

  /** When the note's pairs changed, the transcript written so far is corrected with them. */
  private async applyNotePairs(): Promise<void> {
    const pairs = JSON.stringify(this.vocabulary?.corrections ?? [])
    if (pairs === this.appliedPairs) return
    this.appliedPairs = pairs
    await this.retext((text) => applyCorrections(text, this.correctionTables()))
  }

  /** Reads the note and corrects the whole transcript with the settings' table and the note's pairs; the number of sentences changed. */
  async correctTranscript(): Promise<number> {
    this.assertHere()
    this.vocabulary = await this.readVocabulary()
    this.appliedPairs = JSON.stringify(this.vocabulary?.corrections ?? [])
    return this.retext((text) => applyCorrections(text, this.correctionTables()))
  }

  /**
   * Puts back the recognized text of every line the model tidied or corrected, with the replacement tables applied as they are now.
   * The stages stay checked, so the model does not change them again. The number of sentences restored.
   */
  async restoreRecognized(): Promise<number> {
    this.assertHere()
    if (this.cleanedLines === 0) return 0
    this.vocabulary = await this.readVocabulary()
    const tables = this.correctionTables()
    // Taken now: a stage tidied while the transcript is being written keeps its own originals, to be restored another time.
    const recognized = { ...this.meta.recognized }
    const restored = await this.retext((text, u) => {
      const original = recognized[blockId(u)]
      return original === undefined ? text : applyCorrections(original, tables)
    })
    const left = { ...this.meta.recognized }
    for (const [id, text] of Object.entries(recognized)) if (left[id] === text) delete left[id]
    this.meta.recognized = Object.keys(left).length ? left : undefined
    await this.saveNow()
    this.emitChange()
    return restored
  }

  /**
   * Gives sentences new text and rewrites their transcript lines in place: only the text changes, the time link (which may point at a
   * summary anchor by now), the speaker and the block id stay. The model never changes a line the user edited. The number of sentences changed.
   */
  private async retext(edit: (text: string, u: Utterance) => string, byModel = false): Promise<number> {
    const changed = new Map<string, string>()
    for (const u of this.utterances) {
      const id = blockId(u)
      if (byModel && this.meta.edited?.[id] !== undefined) continue
      const text = edit(u.text, u)
      if (text === u.text) continue
      // The text as recognized is kept the first time the model changes a line; later changes keep that first version.
      if (byModel) {
        const recognized = (this.meta.recognized ??= {})
        recognized[id] ??= u.text
      }
      u.text = text
      changed.set(id, text)
    }
    if (changed.size === 0) return 0
    if (byModel) this.markDirty()
    this.trigger("retext")
    await this.writeIo(async () => {
      const path = this.transcriptPath
      const current = await this.env.store.readTranscript(path)
      const next = retextTranscript(current, changed)
      if (next !== current) await this.env.store.write(path, next)
    })
    return changed.size
  }

  // ---------------------------------------------------------------- editing

  /**
   * Gives a sentence the text the user typed over `shown`, the text the edit began with (the model may have tidied the line meanwhile;
   * the user's text wins). An empty text changes nothing: summaries cite the line. Returns the misheard words the edit corrected, for
   * the user to say whether they hold for the whole meeting.
   */
  editUtterance(u: Utterance, typed: string, shown: string = u.text): Correction[] {
    this.assertHere()
    const text = typed.replace(/\s+/g, " ").trim()
    if (!text || text === shown) return []
    const id = blockId(u)
    const recognized = { ...this.meta.recognized }
    this.meta.edited = { ...this.meta.edited, [id]: this.meta.edited?.[id] ?? recognized[id] ?? u.text }
    // The line is the user's now, so restoring what the model changed must not take the edit away.
    delete recognized[id]
    this.meta.recognized = Object.keys(recognized).length ? recognized : undefined
    this.markDirty()
    void this.retext((old, x) => (x === u ? text : old))
    return learnCorrections(shown, text)
  }

  /** Corrects these words in the whole transcript and in every sentence to come, and has the recognizer favour the right ones. */
  rememberCorrections(pairs: Correction[]): Remembered {
    this.assertHere()
    const before = this.meta.learned
    // A new pair replaces an earlier one for the same word, and its own reverse, which would undo it.
    const kept = (before ?? []).filter((old) => !pairs.some((p) => p.from === old.from || (p.from === old.to && p.to === old.from)))
    this.meta.learned = [...kept, ...pairs]
    const changed = new Map<Utterance, { from: string; to: string }>()
    const tables = correctionTables("", pairs)
    void this.retext((text, u) => {
      const next = applyCorrections(text, tables)
      if (next !== text) changed.set(u, { from: text, to: next })
      return next
    })
    this.markDirty()
    const recognizer = this.retuneAsr()
    const undo = () => {
      this.meta.learned = before
      // A line edited again since keeps its newer text.
      void this.retext((text, u) => (changed.get(u)?.to === text ? changed.get(u)!.from : text))
      this.markDirty()
      this.retuneAsr()
    }
    return { changed: changed.size, recognizer, undo }
  }

  /**
   * Gives the running recognizer the hotwords as they are now. One that labels speakers is not reopened for it: the labels would start
   * over in the middle of the meeting, so it gets the words when it next connects (a resume, a dropped connection).
   */
  private retuneAsr(): Remembered["recognizer"] {
    const run = this.asrRun
    if (!this.isLive || !run?.connect || !run.hotwords) return "never"
    if (this.meta.status !== "recording" || !this.asr) return "next"
    const resolved = this.env.asr(() => this.asrContext())
    // Another service or address chosen during the meeting applies to the next run, as any change of settings does.
    if (!resolved.connect || resolved.id !== run.id || !this.env.asrConsented()) return "next"
    return this.asr.retune(this.watchActivity(resolved.connect), this.asrContext().hotwords, !resolved.speakers) ? "now" : "next"
  }

  // ---------------------------------------------------------------- speakers

  /** Every voice the recognizer told apart, with the name it was given. */
  get voices(): Voice[] {
    return voicesOf(this.meta, this.utterances)
  }

  speakerNameOf(u: Pick<Utterance, "speaker" | "startMs">): string | undefined {
    return nameAt(this.meta, u.speaker, u.startMs)
  }

  /** Names for voices nobody has named yet, proposed by the model. */
  get openGuesses(): SpeakerGuess[] {
    return (this.meta.speakerGuesses ?? []).filter((g) => !this.meta.speakers?.some((s) => s.id === g.id && s.from === g.from))
  }

  dismissGuesses(): void {
    this.meta.speakerGuesses = undefined
    this.markDirty()
    this.emitChange()
  }

  /**
   * Gives voices their names (a blank one takes a name away). What is already written follows: the summaries in the note, and the line in
   * the transcript file that says who S1, S2, … are. The stored text keeps its labels, so a wrong name is put right the same way.
   */
  async nameSpeakers(changes: SpeakerName[]): Promise<void> {
    this.assertHere()
    this.meta.speakers = withNames(this.meta.speakers, changes)
    this.meta.speakerGuesses = this.openGuesses.length ? this.openGuesses : undefined
    this.trigger("speakers")
    this.emitChange()
    await this.saveNow()
    this.assertHere()
    const written = [await this.publishSummary(), await this.writeLegend()]
    if (written.includes(false)) throw new Error(this.error)
  }

  private writeLegend(): Promise<boolean> {
    return this.writeIo(async () => {
      const current = await this.env.store.readTranscript(this.transcriptPath)
      const next = withLegend(current, this.meta.speakers, this.noteLang)
      if (next !== current) await this.env.store.write(this.transcriptPath, next)
    })
  }

  /** Names the note holds, for the model to match voices against and for the user to pick from. */
  async noteNames(): Promise<string[]> {
    return (await this.readVocabulary())?.hotwords ?? []
  }

  /**
   * Asks the model who the unnamed voices are, one stretch at a time, since a number means one voice only within a stretch. What passes the
   * checks is kept as proposals. Nothing is sent without a voice to ask about, a working model service and the user's agreement to it.
   */
  async guessSpeakers(): Promise<void> {
    this.assertHere()
    if (this.guessing.status === "running") return
    const asked = this.voices.filter((v) => !v.name && v.lines.length >= MIN_VOICE_LINES)
    if (asked.length === 0) return
    const llm = this.llmFor("speakers")
    if (llm.problem || !this.llmConsented) return
    this.guessing = { status: "running" }
    this.emitChange()
    try {
      const known = await this.noteNames()
      const starts = stretchStarts(this.meta)
      const found: SpeakerGuess[] = []
      for (const from of new Set(asked.map((v) => v.from))) {
        const voices = asked.filter((v) => v.from === from)
        const named = this.voices.filter((v) => v.from === from && v.name)
        const said = this.utterances.filter((u) => stretchOf(starts, u.startMs) === from)
        const lines = pickLines(said, voices, known, guessBudget(llm.inputLimit), this.noteLang)
        const raw = parseGuesses(await llm.complete(buildGuessMessages(this.meta.title, lines, voices, named, known, this.noteLang), { json: true }))
        if (!raw) throw new Error(t("speakers.unreadable"))
        found.push(...acceptGuesses(raw, said, voices, known))
      }
      const kept = this.openGuesses.filter((g) => !found.some((f) => f.id === g.id && f.from === g.from))
      this.meta.speakerGuesses = kept.length + found.length ? [...kept, ...found] : undefined
      this.guessing = { status: "idle" }
      await this.saveNow()
    } catch (error) {
      this.guessing = { status: "error", message: (error as Error).message }
      throw error
    } finally {
      this.emitChange()
    }
  }

  // ---------------------------------------------------------------- transcript

  /** A final is corrected before it is kept or written, so neither the transcript nor what the summaries read has the misheard word. */
  private onFinal(final: Utterance): void {
    const u = { ...final, text: applyCorrections(final.text, this.correctionTables()) }
    const index = this.utterances.findIndex((x) => x.startMs > u.startMs)
    if (index < 0) this.utterances.push(u)
    else this.utterances.splice(index, 0, u)
    void this.writeIo(() => this.env.store.appendTranscript(this.transcriptPath, utteranceLine(u, this.noteLink)))
    this.trigger("utterance", u)
  }

  private onGap(gap: TranscriptGap): void {
    const last = this.meta.gaps[this.meta.gaps.length - 1]
    if (last && last.reason === gap.reason && gap.startMs - last.endMs < 50) last.endMs = Math.max(last.endMs, gap.endMs)
    else this.meta.gaps.push({ ...gap })
    this.markDirty()
    this.trigger("gap")
  }

  // ---------------------------------------------------------------- summaries

  summarizeNow(): boolean {
    this.assertHere()
    const before = this.meta.summaries.length
    // Stages another computer left unfinished wait to be asked for.
    const waiting = !!this.nextPending()
    this.enqueueSummary(this.durationMs, "manual")
    if (waiting) void this.runQueue()
    return waiting || this.meta.summaries.length > before
  }

  private enqueueSummary(cutoff: number, trigger: SummaryRecord["trigger"]): void {
    const items = uncovered(this.utterances, this.meta.summaries, trigger === "auto" ? cutoff : Infinity)
    const startMs = this.meta.lastCutoffMs
    this.meta.lastCutoffMs = Math.max(this.meta.lastCutoffMs, cutoff)
    this.markDirty()
    if (items.length === 0 || this.llmProblem) return
    this.meta.summaries.push({
      index: this.meta.summaries.length + 1,
      startMs: Math.min(startMs, items[0].startMs),
      endMs: Math.max(cutoff, items[items.length - 1].endMs),
      trigger,
      status: "pending",
      attempts: 0,
      utterances: items.map((u) => Math.round(u.startMs)),
    })
    this.trigger("summary")
    void this.runQueue()
  }

  retrySummary(index: number): void {
    const record = this.meta.summaries.find((s) => s.index === index)
    if (!record || record.status === "running") return
    record.status = "pending"
    record.attempts = 0
    record.error = undefined
    this.trigger("summary")
    void this.runQueue()
  }

  async runQueue(): Promise<void> {
    if (this.readOnly) return
    if (this.queueRunning) {
      this.cutJoin?.()
      return
    }
    this.queueRunning = true
    try {
      // Records wait as pending, not failed, while consent is missing: nothing is lost, and they run once the user agrees.
      let live: boolean
      do {
        for (let record = this.nextPending(); record && this.llmConsented && !this.retired; record = this.nextPending()) await this.runSummary(record)
        live = this.isLive
        await (live ? this.joinTopics() : this.arrangeTopics())
        // A stage may have been cut or retried in the meantime, or the meeting may have ended.
      } while (!this.retired && ((this.nextPending() && this.llmConsented) || (live && !this.isLive)))
    } catch (error) {
      // Callers start the queue and do not wait for it; what a record's own handling missed is logged, not an unhandled rejection.
      console.error("[meeting-live]", error)
    } finally {
      this.queueRunning = false
    }
  }

  private nextPending(): SummaryRecord | undefined {
    return this.meta.summaries.find((s) => s.status === "pending")
  }

  private async runSummary(record: SummaryRecord): Promise<void> {
    const llm = this.llmFor("summary")
    if (llm.problem) {
      record.status = "failed"
      record.error = llm.problem
      this.trigger("summary")
      return
    }
    const keys = new Set(record.utterances)
    const items = this.utterances.filter((u) => keys.has(Math.round(u.startMs)))
    const previous = this.meta.summaries.filter((s) => s.index < record.index)
    record.status = "running"
    record.attempts++
    this.trigger("summary")
    try {
      await this.cleanWindow(record, items)
      const board = topicBoard(previous, this.meta.arrangement)
      const messages = buildSummaryMessages(this.meta.title, this.env.settings().summaryFocus, record, items, previous, board, this.noteLang, namesWithin(this.meta, items))
      const text = await llm.complete(messages, { json: true, limitMs: STAGE_LIMIT_MS })
      const content = parseSummary(text, items, board)
      record.content = content
      // A stage summarized anew has other points than the ones that were arranged.
      if (this.meta.arrangement?.stages.includes(record.index)) this.meta.arrangement = undefined
      record.raw = content ? undefined : text
      record.status = "done"
      this.made.stages.add(record)
      record.error = undefined
      record.model = llm.model
      record.createdAt = new Date().toISOString()
    } catch (error) {
      record.error = (error as Error).message
      if (record.attempts < MAX_SUMMARY_ATTEMPTS) {
        record.status = "pending"
        this.trigger("summary")
        await new Promise((r) => window.setTimeout(r, SUMMARY_RETRY_MS[record.attempts - 1] ?? 20000))
      } else record.status = "failed"
    }
    this.trigger("summary")
    await this.saveNow()
    if (record.status === "done") void this.publishSummary()
  }

  /**
   * Before the summary reads the stage's window, the summary's model tidies it (src/llm/polish.ts) or, set to names only, replaces the
   * misheard known names in it (src/llm/correction.ts). Only the changes that pass the checks are applied. Once per stage, also across
   * reloads (`record.cleaned`). A failure or a reply with nothing usable leaves the text as it was and the summary goes on.
   */
  private async cleanWindow(record: SummaryRecord, items: Utterance[]): Promise<void> {
    const mode = this.env.settings().transcriptCleanup
    if (record.cleaned !== undefined || items.length === 0 || mode === "off") return
    // Read afresh rather than trust the watcher: Obsidian in the background throttles its timers, so a name written a moment ago
    // may not have been picked up yet.
    this.vocabulary = await this.readVocabulary()
    const terms = correctionTerms(this.contextWith(true), this.correctionTables())
    if (mode === "names" && noTerms(terms)) {
      record.cleaned = 0
      return
    }
    const llm = this.llmFor("cleanup")
    try {
      if (mode === "polish") {
        const tidied = new Map<Utterance, string>()
        let read = false
        // A long window (a final stage after a long outage) goes in parts, so neither the request nor the reply grows past a few pages.
        for (let i = 0; i < items.length; i += POLISH_LINES) {
          const part = items.slice(i, i + POLISH_LINES)
          // Tidying is mechanical: reasoning would only add billed output.
          const lines = parsePolish(await llm.complete(buildPolishMessages(part, terms, this.noteLang), { json: true, effort: "off", limitMs: STAGE_LIMIT_MS }))
          if (!lines) {
            console.warn("[meeting-live] the model's tidied lines could not be read; that part keeps its text")
            continue
          }
          read = true
          for (const [u, text] of acceptPolish(lines, part, terms, this.noteLang)) tidied.set(u, text)
        }
        const tables = this.correctionTables()
        // The replacement tables apply to the tidied text as well: a pair the user wrote wins over what the model chose.
        const changed = await this.retext((text, u) => (tidied.has(u) ? applyCorrections(tidied.get(u)!, tables) : text), true)
        // With no reply readable the stage stays unchecked, so a retried summary asks again.
        if (read) record.cleaned = changed
      } else {
        const reply = await llm.complete(buildCorrectionMessages(items, terms, this.noteLang), { json: true, limitMs: STAGE_LIMIT_MS })
        const fixes = acceptFixes(parseFixes(reply), items, terms)
        const window = new Set(items)
        record.cleaned = fixes.length ? await this.retext((text, u) => (window.has(u) ? applyCorrections(text, [fixes]) : text), true) : 0
      }
      // The card's count of tidied lines changes, also for a meeting that has ended and no longer ticks.
      this.emitChange()
    } catch (error) {
      console.warn("[meeting-live] tidying the stage's transcript failed; the summary reads it as it is", error)
    }
  }

  /** Stages regrouped after the meeting; topics joined while it ran do not count. */
  private get arrangedStages(): Set<number> {
    return new Set(this.meta.arrangement?.interim ? [] : this.meta.arrangement?.stages)
  }

  /**
   * Has the model join related topics once there are more than a reader can take in while listening. It only says which belong
   * together. Without a usable reply the board stays as it is, and the next stage asks again.
   */
  private async joinTopics(): Promise<void> {
    // Whatever else comes up is more urgent: a slow reply is given up for the next stage or the end of the meeting.
    const cut = new Promise<undefined>((resolve) => (this.cutJoin = () => resolve(undefined)))
    const before = this.meta.arrangement
    const board = topicBoard(this.meta.summaries, before)
    const llm = this.llmFor("overview")
    if (board.length <= MAX_TOPICS || this.nextPending() || llm.problem || !this.llmConsented) return
    this.arranging = true
    this.trigger("summary")
    const stages = this.meta.summaries.filter(isTopicStage).map((s) => s.index)
    try {
      const reply = await Promise.race([llm.complete(buildJoinMessages(this.meta.title, board), { json: true }), cut])
      const joins = reply === undefined ? undefined : parseJoins(reply)
      const joined = joins && joinTopics(joins, board, (text, sources) => unverifiedNumbers(text, sources.join("\n")))
      // A stage summarized anew in the meantime took the arrangement back; the topics joined here may be gone.
      if (joined && this.meta.arrangement === before) this.meta.arrangement = { stages, ...joined, interim: true, createdAt: new Date().toISOString(), model: llm.model }
    } catch (error) {
      console.warn("[meeting-live] joining the summary's topics failed; they stay as they are", error)
    } finally {
      this.arranging = false
      this.trigger("summary")
      await this.saveNow()
      void this.publishSummary()
    }
  }

  /** Stages whose points are still where the meeting put them, not regrouped. */
  get arrangeBacklog(): SummaryRecord[] {
    const arranged = this.arrangedStages
    return this.meta.summaries.filter((s) => isTopicStage(s) && s.content!.paragraphs.length > 0 && !arranged.has(s.index))
  }

  /**
   * Once the meeting is over, has the model regroup its points by topic, most important first. It only sorts them: every point stays, and
   * a conclusion with a figure its points do not have is not taken. On failure the board stays as it is, with the reason.
   */
  async arrangeTopics(): Promise<void> {
    if (this.meta.status !== "ended" || this.meta.summaries.some((s) => s.status === "pending" || s.status === "running") || this.arranging || this.arrangeBacklog.length === 0) return
    const llm = this.llmFor("overview")
    if (llm.problem || !this.llmConsented) return
    this.arranging = true
    this.trigger("summary")
    const stages = this.meta.summaries.filter(isTopicStage).map((s) => s.index)
    const before = this.meta.arrangement
    try {
      const board = topicBoard(this.meta.summaries, before)
      const { messages, ids } = buildArrangeMessages(this.meta.title, this.env.settings().summaryFocus, board)
      // A short exchange on one matter is in order as it is.
      const ask = async () => {
        const reply = await llm.complete(messages, { json: true })
        const first = parseArrangement(reply, ids)
        if (!first || first.length <= MAX_TOPICS) return first
        const again = await llm.complete([...messages, { role: "assistant", content: reply }, tooManyTopics(first.length)], { json: true }).catch(() => "")
        const second = parseArrangement(again, ids)
        return second?.some((topic) => topic.points.length > 0) ? second : first
      }
      const proposed = board.length === 1 && ids.size <= 8 ? board.map((b) => ({ topic: b.topic, text: b.conclusion.text, points: topicPieces(b).map((p) => p.ref) })) : await ask()
      const accepted = proposed && acceptArrangement(proposed, board, (text, sources) => unverifiedNumbers(text, sources.join("\n")))
      if (!accepted) throw new Error(t("session.arrangeUnreadable"))
      // A stage summarized anew in the meantime took the arrangement back; what was sorted here no longer fits it.
      if (this.meta.arrangement === before) this.meta.arrangement = { stages, ...accepted, createdAt: new Date().toISOString(), model: llm.model }
    } catch (error) {
      this.meta.arrangement = { ...(this.meta.arrangement ?? { stages: [], topics: [] }), error: (error as Error).message }
    } finally {
      this.arranging = false
      this.trigger("summary")
      await this.saveNow()
      void this.publishSummary()
    }
  }

  summaryLink(ms: number): string {
    const u = this.utterances.find((x) => Math.round(x.startMs) === Math.round(ms))
    const target = this.transcriptPath.replace(/\.md$/, "")
    return u ? `[[${target}#^${blockId(u)}|${formatClock(ms)}]]` : formatClock(ms)
  }

  /** The meeting note as a link target. */
  private get noteLink(): string {
    return this.meta.notePath.replace(/\.md$/, "")
  }

  /**
   * The note section holding the summary (empty until a stage is done), and the block each transcript line links back to: the point
   * citing it, else the last point before it in its stage. The board by topic comes first; stages from before 1.2, and replies that
   * could not be read, follow as they were written, with their overview.
   */
  noteSummary(speakers = this.meta.speakers): { markdown: string; anchors: Map<number, string> } {
    const anchors = new Map<number, string>()
    const done = this.meta.summaries.filter((s) => s.status === "done")
    if (done.length === 0) return { markdown: "", anchors }
    const lang = this.noteLang
    const link = (ms: number) => this.summaryLink(ms)
    const wording = done.map((s) => this.named(s, speakers))
    const board = this.board(wording, speakers)
    const cited = new Set<number>()
    const claim = (t: number | undefined, id: string | undefined) => {
      if (t === undefined || !id || cited.has(t)) return
      cited.add(t)
      anchors.set(t, id)
    }
    const pointAnchor = (point: SummaryPoint | undefined) => {
      const t = point?.t === undefined ? undefined : Math.round(point.t)
      const id = t !== undefined && !cited.has(t) ? `${this.id}-t${t}` : undefined
      claim(t, id)
      return id
    }
    /** Points folded away together share one id: it is what a link can lead to. */
    const foldAnchor = (points: SummaryPoint[]) => {
      const times = points.flatMap((p) => (p.t === undefined || cited.has(Math.round(p.t)) ? [] : [Math.round(p.t)]))
      const id = times.length ? `${this.id}-t${times[0]}` : undefined
      for (const t of times) claim(t, id)
      return id
    }
    const topics = boardMarkdown(board, link, lang, { one: pointAnchor, fold: foldAnchor }, this.isLive ? done.at(-1) : undefined)
    for (const s of wording.filter(isTopicStage)) {
      const own = s.utterances.filter((ms) => cited.has(ms)).sort((a, b) => a - b)
      for (const ms of s.utterances) {
        const near = own.filter((c) => c <= ms).at(-1) ?? own[0]
        if (near !== undefined && !anchors.has(ms)) anchors.set(ms, anchors.get(near)!)
      }
    }
    const older = wording.filter((s) => !isTopicStage(s))
    const old = this.olderSummary(older, speakers, link, (s) => {
      const stage = `${this.id}-s${s.index}`
      for (const ms of s.utterances) if (!anchors.has(ms)) anchors.set(ms, stage)
      return (point, first) => {
        if (!first) return pointAnchor(point)
        claim(point?.t === undefined ? undefined : Math.round(point.t), stage)
        return stage
      }
    }, pointAnchor)
    const body = [...(topics ? [topics] : []), ...old]
    if (body.length === 0) body.push(tr(lang, "note.emptyMeeting"), "")
    const unverified = /==/.test(body.join("\n"))
    const through = formatClock(Math.max(...done.map((s) => s.endMs)))
    const markdown = [tr(lang, "note.summaryHead", through), "", ...body, tr(lang, "note.summaryFoot", unverified)].join("\n")
    return { markdown, anchors }
  }

  /** The board as it is to be read: what was just talked about first while the meeting runs, as arranged once that is done. */
  private board(stages: SummaryRecord[], speakers: SpeakerName[] | undefined): BoardTopic[] {
    const names = namesWithin({ ...this.meta, speakers }, this.utterances)
    const word = (text: string) => nameSpeakers(text, names)
    const arrangement = this.meta.arrangement && {
      ...this.meta.arrangement,
      topics: this.meta.arrangement.topics.map((a) => ({
        ...a,
        topic: word(a.topic),
        text: word(a.text),
        brief: a.brief && { ...a.brief, text: word(a.brief.text) },
        table: a.table && { ...a.table, columns: a.table.columns.map(word), rows: a.table.rows.map((row) => row.map(word)) },
      })),
    }
    const board = topicBoard(stages, arrangement)
    const arranged = this.arrangedStages
    const moved = (b: BoardTopic) => (arranged.has(b.last) ? 0 : b.last)
    return board.sort((a, b) => moved(b) - moved(a))
  }

  /** Stages in the layouts before 1.2, under the overview those versions kept. */
  private olderSummary(stages: SummaryRecord[], speakers: SpeakerName[] | undefined, link: (ms: number) => string, anchorFor: (s: SummaryRecord) => LineAnchor, pointAnchor: LineAnchor): string[] {
    const lang = this.noteLang
    const stored = this.meta.overview?.content
    // A meeting converted to topics can still have its original checklist and open questions.
    if (!stages.length && (!stored || stored.paragraphs.length || !(stored.todos.length || stored.open.length))) return []
    const overview = stored && nameContent(recheckFigures(stored, () => this.utterances.map((u) => u.text).join("\n")), namesWithin({ ...this.meta, speakers }, this.utterances))
    const covered = new Set(overview ? this.meta.overview?.stages : [])
    // The stages claim their lines first, the overview's to-dos and questions take what is left, whichever comes first in the note.
    const written = stages.map((s) => summaryMarkdown(s, link, "###", anchorFor(s), lang, !covered.has(s.index)))
    return [...(overview ? [overviewMarkdown(overview, link, "####", lang, pointAnchor)] : []), ...written]
  }

  /** The stage worded with the names of who spoke in it. */
  private named(s: SummaryRecord, speakers = this.meta.speakers): SummaryRecord {
    if (!s.content) return s
    const keys = new Set(s.utterances)
    const content = recheckFigures(s.content, () => this.utterances.filter((u) => keys.has(Math.round(u.startMs))).map((u) => u.text).join("\n"))
    return { ...s, content: nameContent(content, namesWithin({ ...this.meta, speakers }, this.utterances, s.startMs, s.endMs)) }
  }

  /** Writes the summaries into the meeting's note, right below its block, and links each transcript time back to them. */
  publishSummary(): Promise<boolean> {
    const { markdown, anchors } = this.noteSummary()
    const note = this.noteLink
    const speakers = this.meta.speakers
    return this.writeIo(async () => {
      // Ticks are carried from the wording the note holds to the new one, to-do by to-do: two people may have the same task.
      const reworded = this.publishedNames === speakers ? undefined : rewordedTodos(this.noteSummary(this.publishedNames ?? []).markdown, this.noteSummary(speakers ?? []).markdown)
      await this.env.store.editNote(this.meta.notePath, (content) => placeCardHeading(content, this.id, tr(this.noteLang, "note.cardHeading")))
      await this.env.store.editNote(this.meta.notePath, (content) => placeSummary(content, this.id, markdown, reworded))
      this.publishedNames = speakers
      const path = this.transcriptPath
      const current = await this.env.store.readTranscript(path)
      const linked = linkTranscript(current, (ms) => {
        const anchor = anchors.get(ms)
        return anchor ? `${note}#^${anchor}` : note
      })
      if (linked !== current) await this.env.store.write(path, linked)
    })
  }

  // ---------------------------------------------------------------- minutes

  /** The transcript as minutes are written from: whoever has a name speaks under it, the others keep their label. */
  private namedUtterances(): Utterance[] {
    const starts = stretchStarts(this.meta)
    return this.utterances.map((u) => {
      const name = nameAt(this.meta, u.speaker, u.startMs, starts)
      return name ? { startMs: u.startMs, endMs: u.endMs, text: namedText(u, name, this.noteLang) } : u
    })
  }

  async generateMinutes(prompt: string, notes: { path: string; content: string }[], onProgress?: (text: string) => void): Promise<string> {
    this.assertHere()
    const llm = this.llmFor("minutes")
    if (llm.problem) throw new Error(llm.problem)
    if (!this.llmConsented) throw new Error(t("session.consentNeeded"))
    if (this.utterances.length === 0) throw new Error(t("session.noTranscript"))
    this.minutes = { status: "running" }
    this.emitChange()
    try {
      const lang = this.noteLang
      const input = { title: this.meta.title, date: formatDate(new Date(this.meta.createdAt)), utterances: this.namedUtterances(), summaries: this.meta.summaries.map((s) => this.named(s)), notes, lang }
      const text = await writeMinutes(llm, prompt, input, { focus: this.env.settings().summaryFocus, onProgress })
      const path = await this.env.store.uniquePath(this.folder, meetingFile(this.meta.name, tr(lang, "note.minutesFile")), "md")
      const note = this.meta.notePath.replace(/\.md$/, "")
      const doc = [
        "---",
        `meeting: ${this.meta.id}`,
        "type: meeting-minutes",
        `note: "[[${note}]]"`,
        `date: ${this.meta.createdAt.slice(0, 10)}`,
        `transcript: "[[${this.transcriptPath.replace(/\.md$/, "")}]]"`,
        `model: ${llm.model}`,
        `generated: ${formatDateTime(new Date())}`,
        "---",
        "",
        `# ${tr(lang, "note.minutesTitle", this.meta.title)}`,
        "",
        tr(lang, "note.minutesCaution"),
        "",
        text,
        "",
      ].join("\n")
      this.assertHere()
      await this.env.store.write(path, doc)
      this.made.minutes.add(path)
      this.meta.minutes.push(path)
      this.minutes = { status: "idle" }
      await this.saveNow()
      return path
    } catch (error) {
      this.minutes = { status: "error", message: (error as Error).message }
      throw error
    } finally {
      this.emitChange()
      void this.syncName()
    }
  }

  // ---------------------------------------------------------------- persistence

  setCollapsed(collapsed: boolean): void {
    if (!!this.meta.collapsed === collapsed) return
    this.meta.collapsed = collapsed || undefined
    void this.saveNow()
    this.emitChange()
  }

  rename(title: string): void {
    const clean = title.trim()
    if (!clean || clean === this.meta.title) return
    this.meta.title = clean
    void this.saveNow()
    this.emitChange()
  }

  /** Follows the note to a new path; a title never edited by hand follows its name. */
  setNotePath(path: string): Promise<unknown> {
    if (this.meta.title === basename(this.meta.notePath)) this.meta.title = basename(path)
    this.meta.notePath = path
    // The title is one of the names: a live meeting reads its note again under the new name.
    if (this.isLive) void this.noteEdited()
    void this.saveNow()
    this.emitChange()
    return this.syncName()
  }

  /** Renames the meeting folder and files after the note, once nothing is recording or writing minutes into them. */
  syncName(): Promise<unknown> {
    if (!this.meta.name || this.isLive || this.minutes.status === "running") return Promise.resolve()
    return this.writeIo(async () => {
      const from = this.meta.name
      if (!from || this.isLive) return
      const { folder, name } = await this.env.store.renameMeeting(this.folder, from, noteName(this.meta.notePath))
      if (name === from) return
      const moved = (path: string) => movedPath(path, this.folder, folder, from, name)
      for (const segment of this.meta.segments) segment.file = moved(segment.file)
      this.meta.minutes = this.meta.minutes.map(moved)
      this.meta.name = name
      this.folder = folder
      await this.env.store.saveMeta(folder, structuredClone(this.meta))
      this.emitChange()
    })
  }

  /** Whether it was written; a failure is shown by the card. */
  private writeIo(task: () => Promise<void>): Promise<boolean> {
    if (this.readOnly) return Promise.resolve(false)
    this.saveState = "saving"
    const done = this.io
      .then(task)
      .then(() => {
        this.saveState = "saved"
        this.savedAt = Date.now()
        return true
      })
      .catch((error: Error) => {
        this.saveState = "error"
        this.error = t("session.saveFailed", error.message)
        console.error("[meeting-live]", error)
        this.emitChange()
        return false
      })
    this.io = done
    return done
  }

  private markDirty(): void {
    if (this.saveTimer) return
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = undefined
      void this.saveNow()
    }, SAVE_DEBOUNCE_MS)
  }

  /** Writes meeting.json, unless another computer changed it since and nothing is recorded here (`force` for when that just ended). */
  async saveNow(force = this.isLive): Promise<void> {
    if (this.saveTimer) window.clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    this.meta.updatedAt = new Date().toISOString()
    const snapshot = structuredClone(this.meta)
    this.known.add(snapshot.updatedAt)
    await this.writeIo(async () => {
      const onDisk = force ? undefined : await this.env.store.metaStamp(this.folder)
      // While a recording starts or ends here, what it saves at the end counts.
      if (onDisk !== undefined && !this.known.has(onDisk)) return this.transition ? undefined : this.handOver()
      await this.env.store.saveMeta(this.folder, snapshot)
    })
  }

  /** Called on plugin unload. Closes files promptly; anything unfinished is repaired on next launch. */
  shutdown(): void {
    if (this.ticker) window.clearInterval(this.ticker)
    this.stopWatchingNote()
    this.capture?.close().catch(() => undefined)
    this.recorder?.close().catch(() => undefined)
    this.asr?.dispose()
    if (this.saveTimer) window.clearTimeout(this.saveTimer)
  }

  /**
   * Whether a meeting left recording was so by another computer. Before 1.3.1 nothing said which; then a recording whose latest file is
   * not here was made elsewhere, as the computer that records always has it.
   */
  static async isElsewhere(store: MeetingStore, meta: MeetingMeta, machine: string): Promise<boolean> {
    if (!LIVE.has(meta.status)) return false
    if (meta.machine) return meta.machine !== machine
    const last = meta.segments.at(-1)
    return !!last && !(await store.exists(last.file))
  }

  /** Repairs state left by a crash or quit while recording. */
  static async recover(store: MeetingStore, meta: MeetingMeta, repair = true): Promise<boolean> {
    let changed = false
    if (LIVE.has(meta.status)) {
      meta.status = "interrupted"
      // News for the other computers, which tell states apart by this.
      meta.updatedAt = new Date().toISOString()
      changed = true
      const kept: AudioSegment[] = []
      for (const segment of meta.segments) {
        // A file that is not here keeps its place: vaults are often synced without their audio, and the transcript's times count from it.
        if (repair && segment === meta.segments[meta.segments.length - 1] && (await store.exists(segment.file))) {
          try {
            const duration = await repairSegment(store.fullPath(segment.file), segment.format, segment.sampleRate, segment.channels)
            if (duration > 0) segment.durationMs = duration
          } catch (error) {
            console.error("[meeting-live] could not repair the recording", error)
          }
        }
        if (segment.durationMs > 0) {
          segment.startMs = kept.reduce((sum, s) => sum + s.durationMs, 0)
          kept.push(segment)
        }
      }
      meta.segments = kept
    }
    return requeue(meta) || changed
  }
}
