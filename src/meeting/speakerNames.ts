// Whose voice a speaker label stands for. A recognizer numbers voices per connection and starts over on a new one, so a name belongs to
// a label within one stretch of the meeting, never to the number alone. Names live in meeting.json only: the transcript lines and the
// stored summaries keep their labels and are worded with the names where they are shown, so a name can be changed or taken back at any time.
import { tr, type Lang } from "../i18n/index.ts"
import { labelPattern, labelledText, speakerColor, speakerName } from "./speakers.ts"
import { formatClock, type MeetingMeta, type SpeakerName, type SummaryContent, type SummaryPoint, type Utterance } from "./types.ts"

/** One voice: a label within one stretch, with how much it said. */
export interface Voice {
  id: string
  /** Where the stretch starts. */
  from: number
  lines: Utterance[]
  spokenMs: number
  name?: string
}

type VoiceMeta = Pick<MeetingMeta, "segments" | "voiceStarts" | "speakers">

/**
 * Where labels start over, ascending from 0: each connection that labels speakers, as recorded. For audio recorded before connections were
 * noted, each audio segment, since every run opens a connection of its own.
 */
export function stretchStarts(meta: VoiceMeta): number[] {
  const recorded = meta.voiceStarts ?? []
  const first = recorded.length ? Math.min(...recorded) : Infinity
  const before = meta.segments.map((s) => Math.floor(s.startMs)).filter((ms) => ms < first)
  return [...new Set([0, ...before, ...recorded])].sort((a, b) => a - b)
}

/** The start of the stretch a timeline position falls in. */
export function stretchOf(starts: number[], ms: number): number {
  let at = 0
  // Transcript lines are kept in whole milliseconds, so a line starting with its stretch may read a fraction earlier.
  for (const start of starts) if (start <= Math.ceil(ms)) at = start
  return at
}

/**
 * Whether labels may have started over at a moment nobody noted: audio recorded before connections were noted, with more of them than
 * audio segments, or an unknown number. A name may then cover two people.
 */
export function stretchesUnsure(meta: VoiceMeta & Pick<MeetingMeta, "asrLogIds">): boolean {
  const recorded = meta.voiceStarts ?? []
  const before = meta.segments.filter((s) => Math.floor(s.startMs) < (recorded.length ? Math.min(...recorded) : Infinity)).length
  // Only some services give each connection an id to count; where there is none, a reconnect cannot be ruled out.
  const connections = meta.asrLogIds?.length ?? 0
  return before > 0 && (connections === 0 || connections - recorded.length > before)
}

export function nameAt(meta: VoiceMeta, id: string | undefined, ms: number, starts = stretchStarts(meta)): string | undefined {
  if (!id || !meta.speakers?.length) return undefined
  const from = stretchOf(starts, ms)
  return meta.speakers.find((s) => s.id === id && s.from === from)?.name
}

/** Every voice of the meeting, stretch by stretch, the one that spoke longest first. */
export function voicesOf(meta: VoiceMeta, utterances: Utterance[]): Voice[] {
  const starts = stretchStarts(meta)
  const voices = new Map<string, Voice>()
  for (const u of utterances) {
    if (!u.speaker) continue
    const from = stretchOf(starts, u.startMs)
    const key = `${from}:${u.speaker}`
    let voice = voices.get(key)
    if (!voice) voices.set(key, (voice = { id: u.speaker, from, lines: [], spokenMs: 0, name: nameAt(meta, u.speaker, u.startMs, starts) }))
    voice.lines.push(u)
    voice.spokenMs += Math.max(0, u.endMs - u.startMs)
  }
  return [...voices.values()].sort((a, b) => a.from - b.from || b.spokenMs - a.spokenMs)
}

/** The names list with these voices named; a blank name takes the voice's name away. */
export function withNames(names: SpeakerName[] | undefined, changes: SpeakerName[]): SpeakerName[] | undefined {
  const kept = (names ?? []).filter((n) => !changes.some((c) => c.id === n.id && c.from === n.from))
  const next = [...kept, ...changes.map((c) => ({ id: c.id, from: c.from, name: cleanName(c.name) })).filter((c) => c.name)]
  return next.length ? next.sort((a, b) => a.from - b.from || a.id.localeCompare(b.id, "en", { numeric: true })) : undefined
}

export const MAX_NAME = 30

/**
 * A name as it may stand in a note: one line, without the characters that would start a link, a highlight or a block id there. Blank for a
 * numbered label, which would read as another voice.
 */
export function cleanName(name: string): string {
  const clean = name.replace(/[[\]|^#*=`%<>\\]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME).trim()
  return /^(?:说话人|speaker)\s?[A-Za-z0-9]{1,8}$/i.test(clean) ? "" : clean
}

/** The colour slot of a voice; voices given one name share the colour of the first. */
export function voiceColor(meta: VoiceMeta, id: string, name: string | undefined): number {
  return speakerColor((name && meta.speakers?.find((s) => s.name === name)?.id) || id)
}

/** A voice as it is shown: its name, else its numbered label. */
export const voiceLabel = (lang: Lang, id: string, name: string | undefined): string => name ?? speakerName(lang, id)

/** The utterance as a line of plain text with whoever said it in front. */
export function namedText(u: Utterance, name: string | undefined, lang: Lang): string {
  return name ? tr(lang, "speaker.line", name, u.text) : labelledText(u, lang)
}

/**
 * What each label means in text about the lines from `startMs` to `endMs`: only a label that stands for one named person there. A label that
 * does not speak in that stretch of time was taken from the context, so the whole meeting decides. One that means two people, or a
 * named and an unnamed voice, is left out: a wrong name is worse than a number.
 */
export function namesWithin(meta: VoiceMeta, utterances: Utterance[], startMs = -Infinity, endMs = Infinity): Map<string, string> {
  const names = new Map<string, string>()
  if (!meta.speakers?.length) return names
  const starts = stretchStarts(meta)
  const collect = (from: number, to: number) => {
    const found = new Map<string, Set<string | undefined>>()
    for (const u of utterances) {
      if (!u.speaker || u.startMs < from || u.startMs > to) continue
      if (!found.has(u.speaker)) found.set(u.speaker, new Set())
      found.get(u.speaker)!.add(nameAt(meta, u.speaker, u.startMs, starts))
    }
    return found
  }
  const within = collect(startMs, endMs)
  const all = startMs === -Infinity && endMs === Infinity ? within : collect(-Infinity, Infinity)
  for (const [id, anywhere] of all) {
    const [name, ...others] = within.get(id) ?? anywhere
    if (name && others.length === 0) names.set(id, name)
  }
  return names
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const HAN = "\\u3400-\\u9fff"

/** Puts names in place of the labels in text a model wrote. Several numbers behind one label ("说话人 1、2") are named together or not at all. */
export function nameSpeakers(text: string, names: Map<string, string>): string {
  if (names.size === 0) return text
  const ids = [...names.keys()].sort((a, b) => b.length - a.length).map(escape).join("|")
  const label = new RegExp(`${labelPattern(ids).source}( (?=[${HAN}]))?`, "g")
  let result = text.replace(label, (whole, id: string, list: string, space: string | undefined) => {
    const others = [...list.matchAll(/(\s?(?:[、和与/]|,|and|&)\s?)(\d+)/g)]
    if (others.some((m) => !names.has(m[2]))) return whole
    const named = names.get(id)! + others.map((m) => (/[a-z&,]/.test(m[1]) ? m[1] : m[1].trim()) + names.get(m[2])!).join("")
    return named + (space && !new RegExp(`[${HAN}]$`).test(named) ? space : "")
  })
  // The model was told who is who and may have written both: "说话人 3（林总）", "林总（说话人 3）".
  for (const name of new Set(names.values())) result = result.replace(new RegExp(`${escape(name)}\\s?[（(]${escape(name)}[）)]`, "g"), () => name)
  return result
}

/** A summary worded with names; times and the check of its figures are untouched. */
export function nameContent(content: SummaryContent, names: Map<string, string>): SummaryContent {
  if (names.size === 0) return content
  const point = <T extends SummaryPoint>(p: T): T => ({ ...p, text: nameSpeakers(p.text, names) })
  return {
    ...content,
    title: nameSpeakers(content.title, names),
    paragraphs: content.paragraphs.map((p) => ({ ...point(p), topic: nameSpeakers(p.topic, names), ...(p.points && { points: p.points.map(point) }) })),
    todos: content.todos.map(point),
    open: content.open.map(point),
  }
}

// ---------------------------------------------------------------- the transcript file

const LEGEND_LINE = /^> \[!info\] (?:说话人|Speakers)[:：] ?S[^\n]*\n\n?/m
/** Where the header ends: the first recording or sentence of the transcript. */
const FIRST_ENTRY = /^(?:!\[\[|\[\d{2}:\d{2}:\d{2}\] |\[\[[^\]|\n]*\|\d{2}:\d{2}:\d{2}\]\] )/m

/** The transcript with a line under its header saying who S1, S2, … are, for whoever reads the file; without names, no such line. */
export function withLegend(markdown: string, names: SpeakerName[] | undefined, lang: Lang): string {
  const bare = markdown.replace(LEGEND_LINE, "")
  if (!names?.length) return bare
  const entries = names.map((n) => (n.from > 0 ? tr(lang, "note.speakerSince", n.id, n.name, formatClock(n.from, true)) : `S${n.id} ${n.name}`))
  const legend = `${tr(lang, "note.speakerLegend", entries.join(tr(lang, "note.speakerLegendSep")))}\n\n`
  const at = FIRST_ENTRY.exec(bare)?.index ?? bare.length
  return bare.slice(0, at) + legend + bare.slice(at)
}
