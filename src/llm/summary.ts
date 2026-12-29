import { tr, uiLang, type Lang } from "../i18n/index.ts"
import { hasSpeakers, labelledText, labelPattern, speakerName } from "../meeting/speakers.ts"
import { formatClock, parseClock, type MeetingMeta, type SummaryContent, type SummaryParagraph, type SummaryPoint, type SummaryRecord, type TopicTable, type Utterance } from "../meeting/types.ts"
import { isConclusion, sameTopic, shownPoints, topicPieces, type BoardTopic, type Piece, type ProposedJoin, type ProposedTopic } from "../meeting/topics.ts"
import type { ChatMessage } from "./client.ts"
import { spokenNumbers } from "./spokenNumbers.ts"

/** The default up to 1.1; a setting that still holds it follows the new default. */
export const OLD_SUMMARY_FOCUS = `Focus on the questions discussed, decisions and conclusions, action items, key numbers and dates, and disagreements or uncertainties.`
export const DEFAULT_SUMMARY_FOCUS = `Focus on decisions and conclusions, the conditions attached to them, key numbers and dates, changes from what was said before, and disagreements.`

/** What goes wrong when something is put into fewer words. */
const EXACT = `- Short must not mean looser. Keep how much and how many ("several" is not "most", "some" is not "all"), how sure ("expected", "planned", "may", "if"), whose view it is when it is one side's or one person's, and what a statement is limited to (which companies, which product, which year). Do not join two facts under one subject, and state a cause, an order or a contrast only where your source states it. When there is no room for the limit, choose another fact.`

const STAGE_CONTRACT = `You keep the summary of a meeting while it runs. It is a board: one entry per topic, each with a conclusion (where the topic stands now) and points (the facts behind it). Every few minutes you get the raw speech-to-text of the latest stretch and report which topics it moved. Your reader glances at the board during the meeting, and relies on it afterwards without having been there.

Each transcript line starts with a [timestamp]. Report only what the "Current stage" transcript says. The board and the previous stage are context: do not repeat what they already contain.

How to report:
- One entry per topic that moved, usually one to three. When it continues a topic on the board, copy that topic's name exactly. Start a new topic for a new subject, and also when a topic already has more than ten points and this is a separate matter within it. Otherwise keep to the topics there are: a board of more than about twelve cannot be taken in at a glance. Give a new topic a name of two to eight words (at most 12 Chinese characters) that says what the matter is, not what kind of talk it was. Leave out what the whole meeting is about: in a meeting on heat pumps, "Subsidies", not "Heat pump subsidies".
- "text" is the conclusion: one sentence of at most 40 Chinese characters or 25 words, stating where the whole topic stands now: it replaces the conclusion on the board, so what still holds there stays in it. If one sentence cannot cover both, the new matter is a topic of its own. State the answer, amount, decision or status itself. Never describe the conversation: not "they discussed payment terms", but "First payment is 30%, the rest after acceptance".
- "points" are what is new in this stage: usually two or three, up to five when much was said, each one fact in at most 40 Chinese characters or 25 words. Together they keep every fact, figure, date, reason, condition and exception that a reader would miss. Do not repeat the conclusion. When the stage adds a single fact, put it in "text" and leave "points" empty.
- Put a condition or exception in the same sentence as what it limits.
- When something said earlier is revised, say so with both values ("raised from 25% to 30%").

Who says it:
- Write the matter itself. Leave out "the speaker said", "it was mentioned", "they believe".
- Name the party only where the reader needs it: when sides differ, when one side offers or asks and the other has not agreed, or when someone commits to something.
- A question, guess or suggestion is not an answer. Do not report it as a fact; if it was answered, report the answer.
- Keep apart what is done, agreed, planned and expected: a trial is not a purchase, a proposal is not an agreement.

Rules:
- Use only what the transcript says. Do not invent names, numbers or conclusions, and do not add your own suggestions.
- Write numbers in digits with their unit, with the value as spoken.
${EXACT}
- Every figure keeps its year and what it counts: when a new year starts within a sentence, write it. Two companies named one after the other are two entries or two clauses, each with what was said of it.
- The transcript is raw speech recognition. Where a sentence is too broken to tell what it says or whom it is about, leave it out: do not choose a reading, and do not give what is said of one company to the one named before it.
- Leave out small talk and repeated examples. When a figure or name cannot be made out, leave it out and keep the rest; never add remarks such as "unclear" or "to be verified". When nothing of substance was said, return an empty "topics".
- "t": copy the timestamp of the transcript line that supports the conclusion or the point.
- Write in the same language as the transcript.

Output one JSON object only, no code fences:
{"title":"what this stage is about, a few words","topics":[{"topic":"","text":"","t":"00:00:00","points":[{"text":"","t":"00:00:00"}]}]}`

/** How many topics a reader can take in at a glance; a meeting with more matters has them grouped wider. */
export const MAX_TOPICS = 12
/** How many are left when a running meeting's board is joined: few enough that it does not happen again with the next stage. */
const JOIN_TO = 8

const ARRANGE_CONTRACT = `A meeting is over. Its points were noted down by topic while it ran, so topics may overlap, be split up, or hold points that belong elsewhere. Put them in the order that a colleague who was not there can read once and understand.

- Group the points by matter. Merge topics about the same or closely related matters; examples and cases go under the matter they illustrate. At most ${MAX_TOPICS} topics, however long the meeting: usually five to ten.
- Order topics by how much they matter to the outcome of the meeting, not by when they came up; keep related ones next to each other. Side matters go last.
- "topic" is a short heading for the outline: two to six words (at most 12 Chinese characters). Name the matter, not the conclusion or the meeting.
- "text" opens the paragraph in bold. Give the main conclusion in one complete sentence of at most 28 Chinese characters or 18 words. Under "Payment terms", for example: "The first payment rose to 30%." Leave supporting details for the brief. Later points override earlier ones. State the answer, amount, decision or status, with the condition that limits it; do not describe the conversation.
- "brief" is what a reader reads instead of the points: one or two plain sentences, together at most 75 Chinese characters or 45 words. Say how the points hang together: what follows from what, what stands against what, what it depends on. Start with new information. Do not repeat the conclusion, even in other words. It is not a list of the points in prose: name the one or two figures or examples that carry the reasoning and leave the others to the points, which stay at hand. Leave it empty for a topic with a single point.
- "table" is only for points that compare three or more things of one kind (companies, products, options, periods) on the same attributes. The first column names the things, one per row; two to five columns, at most eight rows, a few words or a figure per cell, "" where the points do not say. The brief then says what the table shows, not what is in it. Most topics have no such comparison: leave "table" out.
- In all three use only what the points under that topic say, and only figures that appear in them, written the same way. Keep proposals, plans and expectations marked as such. Add no remarks such as "unclear" or "to be verified".
${EXACT}
- "points" lists the ids of the points that belong to the topic. Use every id exactly once. Do not rewrite points.
- Speaker labels (the word for speaker and a number) stay exactly as given.
- Write in the same language as the points.

Output one JSON object only, no code fences:
{"topics":[{"topic":"","text":"","brief":"","points":["p1","p2"]},{"topic":"","text":"","brief":"","table":{"columns":["",""],"rows":[["",""],["",""],["",""]]},"points":["p3","p4","p5"]}]}`

const JOIN_CONTRACT = `A meeting is running, and the board of its topics has grown too long to take in at a glance. Join topics that are about the same or closely related matters, so that about ${JOIN_TO} remain.

- Join what a reader would look for in one place. A topic that belongs with no other stays alone.
- "from" lists the ids of the topics that make up the entry. Use every id exactly once.
- "topic" is the name: two to eight words (at most 12 Chinese characters), without what the whole meeting is about. Readers remember the names on the board, so keep one of them when it fits the whole.
- "text" is where the joined matter stands now: one sentence of at most 40 Chinese characters or 25 words that covers all its parts. Use only what their conclusions say, and only figures that appear in them, written the same way. State the matter itself; do not describe the conversation.
- For a topic that stays alone, copy its name and leave "text" empty.
- Write in the same language as the topics.

Output one JSON object only, no code fences:
{"topics":[{"topic":"","text":"","from":["t1","t2"]}]}`

/** One transcript line as the model reads it; a speaker is named in `lang` in front of the text. */
export function transcriptLine(u: Utterance, lang: Lang = uiLang()): string {
  return `[${formatClock(u.startMs, true)}] ${labelledText(u, lang)}`
}

export function transcriptLines(utterances: Utterance[], lang: Lang = uiLang()): string {
  return utterances.map((u) => transcriptLine(u, lang)).join("\n")
}

/** Told to the model whenever lines carry speaker labels, so it neither takes them for names nor trusts them across a reconnect. */
const SPEAKER_CAUTION = "Note: some lines begin with a speaker label. Labels are told apart by voice and are not names; the same number may refer to a different person after a connection was lost and restored. To say who said something, copy the label exactly, with its number."

/** Who the labels stand for, so the model follows who is meant; it still writes the label, which is shown as the name and can be renamed. */
function speakerRoster(names: Map<string, string> | undefined, lang: Lang): string[] {
  if (!names?.size) return []
  return [`The speakers identified so far: ${[...names].map(([id, name]) => `${speakerName(lang, id)} = ${name}`).join("; ")}. Still write the label, not the name: it is replaced by the name when shown.`]
}

/** The caution about speaker labels, when any of these utterances has one. */
export const speakerCaution = (utterances: Utterance[]): string | undefined => (hasSpeakers(utterances) ? SPEAKER_CAUTION : undefined)

const stamp = (t: number | undefined) => (t === undefined ? "" : ` [${formatClock(t, true)}]`)

function contentLines(content: SummaryContent): string[] {
  return [
    ...content.paragraphs.flatMap((p) => [`${p.topic ? `${p.topic}: ` : ""}${p.text}${stamp(p.t)}`, ...(p.points ?? []).map((point) => `- ${point.text}${stamp(point.t)}`)]),
    ...content.todos.map((p) => `To-do: ${p.text}${stamp(p.t)}`),
    ...content.open.map((p) => `Open: ${p.text}${stamp(p.t)}`),
  ]
}

/** A summary as timestamped lines, each at the transcript line it cites, so it can stand in for that stretch of the transcript. */
export function summaryUtterances(content: SummaryContent, fallbackMs: number): Utterance[] {
  const at = (t: number | undefined) => t ?? fallbackMs
  return [
    ...content.paragraphs.flatMap((p) => [p, ...(p.points ?? [])].map((point) => ({ startMs: at(point.t ?? p.t), endMs: at(point.t ?? p.t), text: `${p.topic ? `${p.topic}: ` : ""}${point.text}` }))),
    ...content.todos.map((p) => ({ startMs: at(p.t), endMs: at(p.t), text: `To-do: ${p.text}` })),
    ...content.open.map((p) => ({ startMs: at(p.t), endMs: at(p.t), text: `Open: ${p.text}` })),
  ].sort((a, b) => a.startMs - b.startMs)
}

function stageDigest(s: SummaryRecord): string {
  const label = `Stage ${s.index} (${formatClock(s.startMs)}–${formatClock(s.endMs)})${s.content?.title ? ` ${s.content.title}` : ""}`
  if (!s.content) return `${label}:\n${(s.raw ?? "").slice(0, 400)}`
  return [`${label}:`, ...contentLines(s.content)].join("\n")
}

const withFocus = (contract: string, focus: string) => (focus.trim() ? `${contract}\n\nFocus:\n${focus.trim()}` : contract)

export function buildSummaryMessages(title: string, focus: string, window: { startMs: number; endMs: number }, utterances: Utterance[], previous: SummaryRecord[], board: BoardTopic[], lang: Lang = uiLang(), names?: Map<string, string>): ChatMessage[] {
  const last = previous.filter((s) => s.status === "done").at(-1)
  const user = [
    `Meeting: ${title}`,
    "",
    "Board so far (context only), one line per topic with its conclusion:",
    board.length ? board.map((entry) => `${entry.topic} (${shownPoints(entry).length} points): ${entry.conclusion.text}`).join("\n") : "(none)",
    "",
    "Previous stage (context only):",
    last ? stageDigest(last) : "(none)",
    "",
    `Current stage transcript (${formatClock(window.startMs, true)}–${formatClock(window.endMs, true)}):`,
    ...(hasSpeakers(utterances) ? [SPEAKER_CAUTION, ...speakerRoster(names, lang)] : []),
    transcriptLines(utterances, lang),
  ].join("\n")
  return [
    { role: "system", content: withFocus(STAGE_CONTRACT, focus) },
    { role: "user", content: user },
  ]
}

/** Asks for the board's points regrouped, and the short names the request gives them: `ids.get("p3")` is the point's own ref. */
export function buildArrangeMessages(title: string, focus: string, board: BoardTopic[]): { messages: ChatMessage[]; ids: Map<string, string> } {
  const ids = new Map<string, string>()
  const lines = board.map((entry) => {
    const points = topicPieces(entry).map(({ ref, point }) => {
      const id = `p${ids.size + 1}`
      ids.set(id, ref)
      return `${id}. ${point.text}${stamp(point.t)}`
    })
    return [`Topic: ${entry.topic}`, `Conclusion so far: ${entry.conclusion.text}`, ...points].join("\n")
  })
  return {
    messages: [
      { role: "system", content: withFocus(ARRANGE_CONTRACT, focus) },
      { role: "user", content: [`Meeting: ${title}`, "", ...lines.flatMap((l) => [l, ""])].join("\n").trimEnd() },
    ],
    ids,
  }
}

/** Asks which topics of a running meeting's board belong together; "t1" is the first on it. */
export function buildJoinMessages(title: string, board: BoardTopic[]): ChatMessage[] {
  return [
    { role: "system", content: JOIN_CONTRACT },
    { role: "user", content: [`Meeting: ${title}`, "", ...board.map((entry, i) => `t${i + 1}. ${entry.topic}: ${entry.conclusion.text}`)].join("\n") },
  ]
}

/** The follow-up turn when the reply has too many topics to take in at a glance. */
export function tooManyTopics(count: number): ChatMessage {
  return { role: "user", content: `There are ${count} topics; merge related ones into at most ${MAX_TOPICS}, with a conclusion for each. Use every id exactly once. Same JSON shape.` }
}

/** The grouping in a reply, its short names turned back into refs; undefined when the reply cannot be read. */
export function parseArrangement(text: string, ids: Map<string, string>): ProposedTopic[] | undefined {
  try {
    const data = extractJson(text) as Record<string, unknown>
    if (!Array.isArray(data.topics)) return undefined
    const refs = (list: unknown) => (Array.isArray(list) ? (list as unknown[]) : []).map((p) => ids.get(str(p).toLowerCase()) ?? "").filter(Boolean)
    return records(data.topics).map((r) => ({
      topic: oneLine(r.topic),
      text: oneLine(r.text).replace(/。$/, ""),
      points: refs(r.points),
      brief: paragraph(r.brief),
      table: parseTable(r.table),
    }))
  } catch {
    return undefined
  }
}

/** Text for one line of a note: a line break would end the heading, paragraph or table row, and %% would hide what follows. */
const oneLine = (v: unknown) => str(v).replace(/\s*[\r\n]+\s*/g, " ").replace(/%{2,}/g, "%")

/** A paragraph: what would make it a heading, list, quote, table or code block goes. */
const paragraph = (v: unknown) => oneLine(v).replace(/^(?:(?:#{1,6}|[>*+-]|\d+[.)])\s+|>|`{3,}\w*|~{3,}\w*|\|)+\s*/, "")

/** A table in a reply, its rows as lists or as objects by column name. */
function parseTable(v: unknown): ProposedTopic["table"] {
  const { columns, rows } = (v && typeof v === "object" ? v : {}) as Record<string, unknown>
  if (!Array.isArray(columns) || !Array.isArray(rows)) return undefined
  return { columns: columns.map(oneLine), rows: (rows as unknown[]).map((row) => (Array.isArray(row) ? row.map(oneLine) : columns.map((c) => oneLine((row as Record<string, unknown> | null)?.[str(c)])))) }
}

/** Which topics a reply puts together; undefined when it cannot be read. */
export function parseJoins(text: string): ProposedJoin[] | undefined {
  try {
    const data = extractJson(text) as Record<string, unknown>
    if (!Array.isArray(data.topics)) return undefined
    return records(data.topics).map((r) => ({
      topic: oneLine(r.topic),
      text: oneLine(r.text).replace(/。$/, ""),
      from: (Array.isArray(r.from) ? (r.from as unknown[]) : []).map((id) => Number(/^t(\d+)$/i.exec(str(id))?.[1]) - 1).filter((i) => i >= 0),
    }))
  } catch {
    return undefined
  }
}

const NUMBER = /\d+(?:[.,]\d+)*/g
/**
 * A figure highlighted as one piece: a number with its separators, an optional currency symbol in front and a magnitude after it.
 * Chinese magnitudes (万, 亿, 元) may follow after a space; English ones are the words thousand, million, billion and trillion
 * (a space allowed) and the abbreviations k, K, M, B and bn, which must touch the number and end the word, so "5Mbps" and "3 Mb" are
 * not read as millions. A symbol only counts when it does not follow a digit or point, and the number never starts inside a word.
 */
const FIGURE = /(?:(?<![\d.])[$€£¥￥]\s?)?(?<![A-Za-z\d.])\d+(?:[.,:]\d+)*(?:\s?(?:%|[万亿]*元|[万亿]+|(?:[Tt]housand|[Mm]illion|[Bb]illion|[Tt]rillion)\b)|(?:bn|[kKMB])\b)?/g

/** A time on the recording that a model wrote into its text, not something that was said. */
const CLOCK = /^\d{2}:\d{2}:\d{2}$/

const numbersIn = (text: string) => (text.match(NUMBER) ?? []).map((n) => n.replace(/,/g, ""))

/** A speaker label in a model's text. Its number says who spoke; it is not a figure, and the transcript's text never contains it. */
const SPEAKER_LABEL = labelPattern("(?!\\d+\\s?[万亿千百%％])\\d{1,2}")

/** Numbers in the text that the source has neither as whole digits (ignoring spaces and thousands separators) nor in words. */
export function unverifiedNumbers(text: string, source: string): string[] {
  const wanted = numbersIn(text.replace(SPEAKER_LABEL, " "))
  if (wanted.length === 0) return []
  const haystack = source.replace(/[\s,，]/g, "")
  const missing = wanted.filter((n) => !new RegExp(`(?<![\\d.])${n.replace(/\./g, "\\.")}(?!\\.?\\d)`).test(haystack))
  if (missing.length === 0) return []
  const spoken = spokenNumbers(source)
  return [...new Set(missing.filter((n) => !spoken.has(n) && !spoken.has(String(Number(n)))))]
}

export interface TextPart {
  text: string
  figure: boolean
  unverified: boolean
}

/** Splits text so figures can be emphasized, flagging those containing an unverified number. */
export function splitFigures(item: SummaryPoint): TextPart[] {
  const parts: TextPart[] = []
  let last = 0
  const labels = [...item.text.matchAll(SPEAKER_LABEL)].map((m) => [m.index, m.index + m[0].length])
  for (const match of item.text.matchAll(FIGURE)) {
    // Summaries stored before labels were told from figures list the label's number as unverified.
    if (labels.some(([from, to]) => match.index >= from && match.index < to)) continue
    if (match.index > last) parts.push({ text: item.text.slice(last, match.index), figure: false, unverified: false })
    parts.push({ text: match[0], figure: true, unverified: !CLOCK.test(match[0]) && numbersIn(match[0]).some((n) => item.unverified.includes(n)) })
    last = match.index + match[0].length
  }
  if (last < item.text.length) parts.push({ text: item.text.slice(last), figure: false, unverified: false })
  return parts
}

/** Maps a cited time to the closest utterance start in the window, so links land on real lines. */
function snapTime(raw: unknown, utterances: Utterance[]): number | undefined {
  if (typeof raw !== "string" || utterances.length === 0) return undefined
  const t = parseClock(raw)
  if (t === undefined) return undefined
  let best: Utterance | undefined
  for (const u of utterances) {
    if (u.startMs <= t + 999 && (!best || u.startMs > best.startMs)) best = u
  }
  return (best ?? utterances[0]).startMs
}

function extractJson(text: string): unknown {
  const stripped = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "")
  const start = stripped.indexOf("{")
  const end = stripped.lastIndexOf("}")
  if (start < 0 || end <= start) throw new Error("no JSON object")
  return JSON.parse(stripped.slice(start, end + 1))
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : Array.isArray(v) ? v.map(str).filter(Boolean).join("；") : "")

/** The entries of a list a model may have written as a single entry. */
const listed = (v: unknown) => records(Array.isArray(v) ? v : v ? [v] : [])

const records = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []).map((x) => (x && typeof x === "object" ? x : { text: x }) as Record<string, unknown>)

/**
 * Parses a stage's report; citations snap to the given utterances and numbers are checked against them. An entry also takes up what
 * its topic had before, so its numbers may come from there; those that were in doubt there stay in doubt. A reply with content that
 * cannot be read as topics is undefined, so that it is kept as it came.
 */
export function parseSummary(text: string, utterances: Utterance[], board: BoardTopic[] = []): SummaryContent | undefined {
  let data: Record<string, unknown>
  try {
    data = extractJson(text) as Record<string, unknown>
  } catch {
    return undefined
  }
  // Some models answer with the key of the layout they know best.
  const reported = data.topics ?? data.paragraphs
  if (reported === undefined || reported === null) return undefined
  const said = utterances.map((u) => u.text).join("\n")
  const paragraphs = listed(reported).flatMap((r): SummaryParagraph[] => {
    const topic = str(r.topic)
    const before = board.filter((entry) => sameTopic(entry.topic, topic)).flatMap((entry) => [entry.conclusion, ...entry.points.map((p) => p.point)])
    const source = [said, ...before.filter((p) => p.unverified.length === 0).map((p) => p.text)].join("\n")
    const point = (record: Record<string, unknown>): SummaryPoint => {
      // Entries of a list, not sentences of a text: some come with a full stop, some without. The time belongs in "t".
      const body = str(record.text).replace(/\s*[[(（【]\d{2}:\d{2}:\d{2}[\])）】]/g, "").replace(/。$/, "")
      return { text: body, t: snapTime(record.t, utterances), unverified: unverifiedNumbers(body, source) }
    }
    const points = listed(r.points).map(point).filter((p) => p.text)
    const head = point(r)
    if (!head.text && points.length === 0) return []
    // Without a conclusion the first point has to stand for it.
    return [{ topic, ...(head.text ? head : points.shift()!), points }]
  })
  if (paragraphs.length === 0 && listed(reported).length > 0) return undefined
  return { title: str(data.title), layout: "topics", paragraphs, todos: [], open: [] }
}

/** The content with figures no longer in doubt that its transcript has in words; summaries before 1.2 flagged those. */
export function recheckFigures(content: SummaryContent, source: () => string): SummaryContent {
  if (!hasUnverified(content)) return content
  const text = source()
  const recheck = <T extends SummaryPoint>(p: T): T => (p.unverified.length ? { ...p, unverified: unverifiedNumbers(p.unverified.join(" "), text) } : p)
  return { ...content, paragraphs: content.paragraphs.map((p) => ({ ...recheck(p), ...(p.points && { points: p.points.map(recheck) }) })), todos: content.todos.map(recheck), open: content.open.map(recheck) }
}

type LegacyKind = "fact" | "opinion" | "todo" | "open"
type LegacyItem = SummaryPoint & { kind: LegacyKind }

interface LegacySections {
  topics?: { text: string; t?: number }[]
  conclusions?: { text: string; t?: number }[]
  figures?: { value: string; context: string; t?: number; verified: boolean }[]
  conflicts?: { text: string; t?: number }[]
}

/** Orders items by cited time; an uncited item stays right after the item before it. */
function chronological(items: LegacyItem[]): LegacyItem[] {
  let last = -Infinity
  return items
    .map((item, i) => ({ item, i, key: (last = item.t ?? last) }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((x) => x.item)
}

function sectionItems(old: LegacySections): LegacyItem[] {
  const items = (kind: LegacyKind, list: { text: string; t?: number }[] = []): LegacyItem[] => list.map((p) => ({ kind, text: p.text, t: p.t, unverified: [] }))
  const figures = (old.figures ?? []).map((f): LegacyItem => ({ kind: "fact", text: `${f.context} ${f.value}`.trim(), t: f.t, unverified: f.verified ? [] : numbersIn(f.value) }))
  return chronological([...items("fact", old.topics), ...figures, ...items("opinion", old.conclusions), ...items("open", old.conflicts)])
}

/**
 * Converts summaries saved as marked points or in the earlier sectioned layout: each fact or opinion
 * becomes its own paragraph so its citation survives. Follow-up suggestions of the sectioned layout are dropped.
 */
export function upgradeSummaries(meta: MeetingMeta): void {
  for (const record of meta.summaries) {
    const old = record.content as LegacySections | { title: string; items: LegacyItem[] } | SummaryContent | undefined
    if (!old || "paragraphs" in old) continue
    const items = "items" in old ? old.items : sectionItems(old)
    const pick = (...kinds: LegacyKind[]) => items.filter((i) => kinds.includes(i.kind)).map(({ text, t, unverified }) => ({ text, t, unverified }))
    record.content = {
      title: "title" in old ? old.title : "",
      paragraphs: pick("fact", "opinion").map((p) => ({ topic: "", ...p })),
      todos: pick("todo"),
      open: pick("open"),
    }
  }
}

export function isEmptySummary(content: SummaryContent): boolean {
  return content.paragraphs.length + content.todos.length + content.open.length === 0
}

export type TimeLink = (ms: number) => string

function cite(t: number | undefined, link: TimeLink): string {
  return t === undefined ? "" : ` ${link(t)}`
}

/** Point text with unverified figures highlighted; every other figure stays plain so emphasis keeps its meaning. */
function pointText(point: SummaryPoint): string {
  return splitFigures(point).map((p) => (p.unverified ? `==${p.text}==` : p.text)).join("")
}

function pointMarkdown(point: SummaryPoint, link: TimeLink): string {
  return `${pointText(point)}${cite(point.t, link)}`
}

/** Whether any point of the content has a figure the transcript does not contain. */
export function hasUnverified(content: SummaryContent | undefined): boolean {
  return !!content && [...content.paragraphs, ...content.paragraphs.flatMap((p) => p.points ?? []), ...content.todos, ...content.open].some((p) => splitFigures(p).some((part) => part.unverified))
}

/** Block id to put on a summary line, if any; `first` marks the first line of a stage. */
export type LineAnchor = (point: SummaryPoint | undefined, first: boolean) => string | undefined

const anchored = (line: string, id: string | undefined) => (id ? `${line} ^${id}` : line)

/** The clock range a stage covers, as it reads in the stage's heading. */
const stageRange = (record: SummaryRecord) => `${formatClock(record.startMs)}–${formatClock(record.endMs)}`

/** To-dos and open questions, each under its own small heading (`level` is its `#` run). */
function listMarkdown(content: SummaryContent, link: TimeLink, mark: (line: string, point: SummaryPoint) => string, lang: Lang, level: string): string[] {
  const lines: string[] = []
  if (content.todos.length) lines.push(`${level} ${tr(lang, "note.todo")}`, ...content.todos.map((p) => mark(`- [ ] ${pointMarkdown(p, link)}`, p)), "")
  if (content.open.length) lines.push(`${level} ${tr(lang, "note.open")}`, ...content.open.map((p) => mark(`- ${pointMarkdown(p, link)}`, p)), "")
  return lines
}

/** Stage detail: each topic on its own line with its time, the paragraph below it; the stage's own to-dos and open questions only when `lists` says so. */
function contentMarkdown(content: SummaryContent, link: TimeLink, lang: Lang, level: string, lists: boolean, anchor?: LineAnchor): string[] {
  const lines: string[] = []
  let first = true
  const mark = (line: string, point: SummaryPoint) => {
    const id = anchor?.(point, first)
    first = false
    return anchored(line, id)
  }
  for (const p of content.paragraphs) {
    const block = p.topic ? `**${p.topic}**${cite(p.t, link)}\n${pointText(p)}` : pointMarkdown(p, link)
    lines.push(mark(block, p), ...(p.points ?? []).map((point) => mark(`- ${pointMarkdown(point, link)}`, point)), "")
  }
  // A stage with nothing but lists keeps them: the stage's anchor needs a line to sit on.
  if (lists || content.paragraphs.length === 0) lines.push(...listMarkdown(content, link, mark, lang, level))
  return lines
}

/**
 * A stage as note text, with its fixed labels in `lang`; the model's own wording is kept as it came.
 * `lists: false` leaves out its to-dos and open questions, for a stage the overview already lists them for.
 */
export function summaryMarkdown(record: SummaryRecord, link: TimeLink, heading = "##", anchor?: LineAnchor, lang: Lang = uiLang(), lists = true): string {
  const name = record.content?.title || tr(lang, "note.stage", record.index)
  const lines: string[] = [`${heading} ${name} · ${stageRange(record)}`, ""]
  if (record.content) lines.push(...(isEmptySummary(record.content) ? [anchored(tr(lang, "note.emptyStage"), anchor?.(undefined, true)), ""] : contentMarkdown(record.content, link, lang, `${heading}#`, lists, anchor)))
  else if (record.raw) lines.push(anchored(record.raw.trimEnd(), anchor?.(undefined, true)), "")
  return lines.join("\n")
}

/** The overview as a short index, a line per topic, then the meeting's to-dos and open questions once; `level` is the `#` run of their labels. */
export function overviewMarkdown(content: SummaryContent, link: TimeLink, level = "####", lang: Lang = uiLang(), anchor?: LineAnchor): string {
  const topics = content.paragraphs.map((p) => `- ${p.topic ? `**${p.topic}**${tr(lang, "note.topicSep")}` : ""}${pointMarkdown(p, link)}`)
  const mark = (line: string, point: SummaryPoint) => anchored(line, anchor?.(point, false))
  return [...topics, ...(topics.length ? [""] : []), ...listMarkdown(content, link, mark, lang, level)].join("\n")
}

/** What was just said while the meeting runs: the stage it came in, whose topics are set apart. */
export interface FreshStage {
  index: number
  startMs: number
  endMs: number
}

/** Block ids for the board's lines: `one` for a line of its own, `fold` for points folded away together, which share the id of their block. */
export interface BoardAnchors {
  one: (point: SummaryPoint) => string | undefined
  fold: (points: SummaryPoint[]) => string | undefined
}

/** Most new points under a topic just updated; a stage is asked for no more than this. */
const MAX_NEW = 5
/** Old arrangements stored headings without a stop. Only remove a verbatim first sentence, never a shared prefix. */
function topicLead(entry: BoardTopic, lang: Lang): string {
  const text = pointText(entry.conclusion).trim().replace(/^\*\*([^*]+)\*\*([。！？.!?…]?)$/u, "$1$2").trim()
  const complete = /[。！？.!?…][”’」』"']*$/u.test(text)
  const chinese = /\p{Script=Han}/u.test(text) || (lang === "zh" && !/[a-z]/i.test(text))
  const stop = complete ? "" : chinese ? "。" : "."
  const lead = text + stop
  let detail = entry.brief ? pointText(entry.brief).trim() : ""
  if (detail === text || detail === lead) detail = ""
  else if (detail.startsWith(lead) && (/[。！？][”’」』"']*$/u.test(lead) || /\s/.test(detail.charAt(lead.length)))) detail = detail.slice(lead.length).trimStart()
  return detail ? `**${lead}** ${detail}` : `**${lead}**`
}

/** Points that stand open under a topic without a brief; folding a single one more away saves no room. */
const MAX_OPEN = 3

/** The kind of callout that holds folded points. Without the plugin Obsidian shows it as an ordinary folded note. */
export const FOLD_CALLOUT = "meeting-more"

/**
 * The board as note text, short enough to take in at a glance, with every point behind it. While the meeting runs (`fresh`) the
 * topics just updated lead with their new points; every other topic is one row that unfolds into its points. Afterwards every topic
 * is a section under its name: a bold conclusion, the brief, a table where things are compared, and all points folded. Every point is written once.
 */
export function boardMarkdown(board: BoardTopic[], link: TimeLink, lang: Lang, anchors: BoardAnchors, fresh?: FreshStage): string {
  const name = (entry: BoardTopic) => entry.topic || tr(lang, "note.otherTopic")
  const line = (piece: Piece) => anchored(`- ${pointMarkdown(piece.point, link)}`, anchors.one(piece.point))
  const headline = (entry: BoardTopic, text: string) => `**${name(entry)}**${tr(lang, "note.topicSep")}${text}`
  /** A conclusion with a time of its own, for a topic without points that carry one. */
  const alone = (entry: BoardTopic) => anchored(pointMarkdown(entry.conclusion, link), anchors.one(entry.conclusion))
  const fold = (label: string, pieces: Piece[]) => {
    const id = anchors.fold(pieces.map((p) => p.point))
    // An id inside a callout leads nowhere, so the callout has one; it has to stand on a line of its own.
    return [`> [!${FOLD_CALLOUT}]- ${label}`, ...pieces.map((p) => `> - ${pointMarkdown(p.point, link)}`), "", ...(id ? [`^${id}`, ""] : [])]
  }
  const out: string[] = []
  if (fresh) {
    const updated = board.filter((entry) => entry.last === fresh.index)
    if (updated.length) out.push(`#### ${tr(lang, "note.justNow")} · ${formatClock(fresh.startMs)}–${formatClock(fresh.endMs)}`)
    for (const entry of updated) {
      const points = shownPoints(entry)
      // A conclusion already replaced is not news unless it is all its stage said, and topics joined just now would bring all their points at once.
      const replaced = (p: Piece) => isConclusion(p.ref) && entry.points.some((other) => other.ref.startsWith(`${p.ref}.`))
      const now = points.filter((p) => p.stage === fresh.index && !replaced(p)).slice(-MAX_NEW)
      const before = points.filter((p) => !now.includes(p))
      out.push(`- ${headline(entry, now.length ? pointText(entry.conclusion) : alone(entry))}`, ...now.map((p) => `    ${line(p)}`), "")
      if (before.length) out.push(...fold(tr(lang, "note.pointsMore", name(entry), before.length), before))
    }
    const others = board.filter((entry) => !updated.includes(entry))
    if (updated.length && others.length) out.push(`#### ${tr(lang, "note.otherTopics")}`)
    let listed = false
    for (const entry of others) {
      const points = shownPoints(entry)
      // Rows of either kind keep apart, or Obsidian takes a row for part of the callout above it.
      if (points.length) out.push(...(listed ? [""] : []), ...fold(headline(entry, pointText(entry.conclusion)), points))
      else out.push(`- ${headline(entry, alone(entry))}`)
      listed = points.length === 0
    }
    if (listed) out.push("")
    return out.join("\n")
  }
  // A matter settled in one statement needs no section: those that matter most lead, the others close.
  const single = (entry: BoardTopic) => shownPoints(entry).length === 0
  const first = board.findIndex((entry) => !single(entry))
  const row = (entry: BoardTopic) => `- ${headline(entry, alone(entry))}`
  const lead = first < 0 ? board : board.slice(0, first)
  if (lead.length) out.push(...lead.map(row), "")
  const sections = board.slice(lead.length)
  for (const entry of sections.filter((e) => !single(e))) {
    const points = shownPoints(entry)
    out.push(`### ${name(entry)}`, "", topicLead(entry, lang), "")
    if (entry.brief) {
      if (entry.table) out.push(...tableMarkdown(entry.table), "")
      out.push(...fold(tr(lang, "note.pointsAll", points.length), points))
      continue
    }
    // Before a brief is available the latest points stand open.
    const open = points.length <= MAX_OPEN + 1 ? points : points.slice(-MAX_OPEN)
    const rest = points.slice(0, points.length - open.length)
    out.push(...open.map(line), "")
    if (rest.length) out.push(...fold(tr(lang, "note.pointsRest", rest.length), rest))
  }
  const others = sections.filter(single)
  if (others.length) out.push(`#### ${tr(lang, "note.otherMatters")}`, ...others.map(row), "")
  return out.join("\n")
}

function tableMarkdown(table: TopicTable): string[] {
  const row = (cells: string[]) => `| ${cells.join(" | ")} |`
  const cell = (text: string) => pointText({ text, unverified: table.unverified }).replace(/\\*\|/g, "\\|") || "—"
  return [row(table.columns.map(cell)), row(table.columns.map(() => "---")), ...table.rows.map((cells) => row(cells.map(cell)))]
}
