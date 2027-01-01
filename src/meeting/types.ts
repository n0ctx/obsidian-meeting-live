import type { Correction } from "../asr/corrections.ts"
import { tr, uiLang, type Lang } from "../i18n/index.ts"
import type { TypedRun } from "./noteTimes.ts"

export type MeetingStatus = "idle" | "recording" | "paused" | "stopping" | "ended" | "interrupted"

export type AudioFormat = "ogg" | "wav"

export interface AudioSegment {
  /** Vault path of the audio file. */
  file: string
  format: AudioFormat
  /** Position of the segment on the meeting timeline. */
  startMs: number
  durationMs: number
  startedAt: string
  sampleRate: number
  channels: number
  /** Id of the speech-recognition provider this stretch of audio was sent to; absent when no recognizer ran or before this was recorded. */
  asrProvider?: string
}

/** Why a stretch of audio was not transcribed, for wording the reason in whichever language it is read. */
export type GapCode = "overflow" | "disconnected" | "unconfigured" | "unsent"

export interface TranscriptGap {
  startMs: number
  endMs: number
  /** The reason in the language of the interface when the gap was recorded. */
  reason: string
  /** Absent from gaps recorded before reasons had codes. */
  code?: GapCode
}

export interface Utterance {
  startMs: number
  endMs: number
  text: string
  /** Id of the speaker ("1", "2", …) when the recognizer separates speakers, by voice and not by identity; kept in the transcript line. */
  speaker?: string
}

export interface SummaryPoint {
  text: string
  /** Timeline position of the supporting transcript line. */
  t?: number
  /** Numbers in the text that do not appear in the source transcript. */
  unverified: string[]
}

export interface SummaryParagraph extends SummaryPoint {
  /** What the paragraph is about, in a few words. */
  topic: string
  /** With `layout: "topics"` the text is where the topic stands, and these are the points behind it. */
  points?: SummaryPoint[]
}

export interface SummaryContent {
  title: string
  /** Stages since 1.2 report by topic (see topics.ts). Absent for older ones, which are prose and are shown as they were written. */
  layout?: "topics"
  /** One paragraph per topic, in the order discussed. */
  paragraphs: SummaryParagraph[]
  /** Only in older summaries; written empty since, because versions before 1.2 read them. */
  todos: SummaryPoint[]
  /** Disagreements and questions left unanswered; as `todos`, only in older summaries. */
  open: SummaryPoint[]
}

/** A topic's points told in a few connected sentences; `unverified` as in a point, against the points. */
export interface TopicBrief {
  text: string
  unverified: string[]
}

/** Things of one kind side by side, one per row, named in the first column. */
export interface TopicTable {
  columns: string[]
  /** As many cells as there are columns; empty where the points say nothing. */
  rows: string[][]
  unverified: string[]
}

/** The points of the meeting regrouped once it is over; points are named by their place in the stages (see topics.ts). */
export interface TopicArrangement {
  /** Indexes of the stages whose points are in it; later stages are folded in as they come. */
  stages: number[]
  topics: {
    topic: string
    /** Where the topic stands. */
    text: string
    t?: number
    unverified: string[]
    /** The piece its text is, word for word, when it was not written while arranging. */
    ref?: string
    points: string[]
    brief?: TopicBrief
    table?: TopicTable
  }[]
  /** Topics only joined while the meeting ran, because there were too many; the grouping proper is still to come. */
  interim?: boolean
  /** Why the latest attempt failed; the grouping before it stays. */
  error?: string
  createdAt?: string
  model?: string
}

/** Running overview that versions before 1.2 kept above the stages; still shown for their meetings. */
export interface MeetingOverview {
  /** Indexes of the stage summaries merged into the overview. */
  stages: number[]
  content?: SummaryContent
  /** Why the latest update failed; the previous content stays. */
  error?: string
  createdAt?: string
  model?: string
}

/** Who a speaker label stands for in one stretch of the meeting, as the user said (see speakerNames.ts). */
export interface SpeakerName {
  id: string
  /** Where the stretch starts on the timeline: labels start over whenever recognition connects anew. */
  from: number
  name: string
}

/** A name the model proposes for a voice; it counts for nothing until the user takes it. */
export interface SpeakerGuess extends SpeakerName {
  /** Start of the transcript line it rests on. */
  t: number
}

export type SummaryStatus = "pending" | "running" | "done" | "failed"

export interface SummaryRecord {
  index: number
  startMs: number
  endMs: number
  trigger: "auto" | "manual" | "final"
  status: SummaryStatus
  attempts: number
  /** Start times of the utterances this summary covers. */
  utterances: number[]
  error?: string
  createdAt?: string
  model?: string
  content?: SummaryContent
  /** Model output kept verbatim when it could not be parsed as structured JSON. */
  raw?: string
  /** How many of the stage's lines the model tidied or corrected; set once the stage was checked, so it is not sent again. */
  cleaned?: number
}

/** What the model was used for in a meeting, for adding up its tokens. */
export type UsageKind = "cleanup" | "summary" | "overview" | "minutes" | "speakers"

/** Tokens a meeting's requests of one kind used, as the service reported them. */
export interface UsageTotals {
  requests: number
  input: number
  cached: number
  output: number
  reasoning: number
}

export interface MeetingMeta {
  version: 1
  id: string
  title: string
  /** Name of the meeting folder and prefix of its files, following the note's name; absent for meetings created before files were named. */
  name?: string
  /**
   * The raw transcript's file name after the meeting name ("原始转写.md", "Raw transcript.md"), fixed when the meeting is created.
   * Absent for meetings created before it was stored, which use the Chinese name.
   */
  transcriptFile?: string
  notePath: string
  createdAt: string
  updatedAt: string
  status: MeetingStatus
  segments: AudioSegment[]
  gaps: TranscriptGap[]
  summaries: SummaryRecord[]
  overview?: MeetingOverview
  arrangement?: TopicArrangement
  /** Timeline position up to which automatic summary windows have been cut. */
  lastCutoffMs: number
  asrLogIds: string[]
  minutes: string[]
  /**
   * The computer that records it or did last, as machine.ts names it. A vault is often shared between computers, and only this one may
   * repair a recording that was cut off: seen from any other, a recording in progress looks the same. Absent before 1.3.1.
   */
  machine?: string
  /** The card is folded into a single-line capsule. */
  collapsed?: boolean
  /** The recognized text of each line the model changed, by block id, as it was before the first change; restored on request. */
  recognized?: Record<string, string>
  /** The recognized text of each line the user edited, by block id. The model leaves these lines alone, and restoring does not touch them. */
  edited?: Record<string, string>
  /** Misheard words the user chose to have corrected throughout the meeting while editing its transcript. */
  learned?: Correction[]
  usage?: Partial<Record<UsageKind, UsageTotals>>
  /** Where a connection that labels speakers began, on the timeline: from there on a number may mean someone else. */
  voiceStarts?: number[]
  speakers?: SpeakerName[]
  speakerGuesses?: SpeakerGuess[]
  /** The user's own text in the note and when each stretch of it was typed (see noteTimes.ts). Absent for meetings recorded before 1.3. */
  typed?: TypedRun[]
}

export function totalDuration(meta: MeetingMeta): number {
  return meta.segments.reduce((sum, s) => sum + s.durationMs, 0)
}

export function formatClock(ms: number, forceHours = false): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(2, "0")
  const ss = String(s).padStart(2, "0")
  return h > 0 || forceHours ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`
}

const pad = (n: number) => String(n).padStart(2, "0")

/** Local ISO-8601 timestamp with offset, e.g. 2026-10-27T14:30:00+08:00. */
export function localTimestamp(date = new Date()): string {
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? "+" : "-"
  const abs = Math.abs(offset)
  return `${formatDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

export function formatDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function formatDateTime(date: Date): string {
  return `${formatDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatShortDateTime(date: Date, lang: Lang = uiLang()): string {
  return tr(lang, "format.shortDateTime", date.getMonth() + 1, date.getDate(), `${pad(date.getHours())}:${pad(date.getMinutes())}`)
}

export function parseClock(text: string): number | undefined {
  const parts = text.trim().split(":").map((p) => Number(p))
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !Number.isFinite(p) || p < 0)) return undefined
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]]
  return ((h * 60 + m) * 60 + s) * 1000
}
