// The summary by topic. Each stage reports which topics it moved and what is new on them; here those reports become one entry per
// topic: where it stands now, and every point made on it. After the meeting the model may regroup the points (TopicArrangement); it
// only refers to them, so no point can get lost or reworded on the way.
import type { SummaryParagraph, SummaryPoint, SummaryRecord, TopicArrangement, TopicBrief, TopicTable } from "./types.ts"

export interface Piece {
  /** Stage, topic and point, counted from the stage's own content: "4.0.2"; "4.0" is the conclusion itself. */
  ref: string
  stage: number
  point: SummaryPoint
}

export interface BoardTopic {
  topic: string
  /** Where the topic stands. */
  conclusion: SummaryPoint
  /** The conclusion's own piece; none when it was written while arranging, from the points. */
  ref?: string
  /** Every point made on it, repeats and replaced conclusions included; what is worth showing is `shownPoints`. */
  points: Piece[]
  /** The last stage that moved it. */
  last: number
  /** Its points in a few sentences and, where they compare things, side by side; written while arranging. */
  brief?: TopicBrief
  table?: TopicTable
}

export const isTopicStage = (s: SummaryRecord): boolean => s.status === "done" && s.content?.layout === "topics"

const nameKey = (topic: string) => topic.toLowerCase().replace(/[\s\p{P}]/gu, "")
export const sameTopic = (a: string, b: string): boolean => nameKey(a) === nameKey(b)

/** A text as its clauses, whatever the spacing and the punctuation between them: "|首笔30%|尾款验收后付|". */
const clauses = (text: string) =>
  `|${text
    .toLowerCase()
    .replace(/(?<=\d),(?=\d{3})|\s/g, "")
    .split(/[，。；！？,;!?]|\.(?!\d)/)
    .filter(Boolean)
    .join("|")}|`

/** Whether one of `others` says the same word for word, alone or among other clauses. Anything looser takes a "not" or a swapped figure for a repeat. */
export function repeated(text: string, others: string[]): boolean {
  const own = clauses(text)
  return others.some((other) => clauses(other).includes(own))
}

function byTime(points: Piece[]): Piece[] {
  let last = -Infinity
  return points
    .map((piece, i) => ({ piece, i, at: (last = piece.point.t ?? last) }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.piece)
}

function piecesOf(stages: SummaryRecord[]): Map<string, Piece> {
  const pieces = new Map<string, Piece>()
  for (const s of stages) {
    s.content!.paragraphs.forEach((p, i) => {
      pieces.set(`${s.index}.${i}`, { ref: `${s.index}.${i}`, stage: s.index, point: { text: p.text, t: p.t, unverified: p.unverified } })
      p.points?.forEach((point, k) => pieces.set(`${s.index}.${i}.${k}`, { ref: `${s.index}.${i}.${k}`, stage: s.index, point }))
    })
  }
  return pieces
}

/** One entry per topic from the stages' reports: the arranged ones as arranged, later stages folded into them. */
export function topicBoard(summaries: SummaryRecord[], arrangement?: TopicArrangement): BoardTopic[] {
  const stages = summaries.filter(isTopicStage).sort((a, b) => a.index - b.index)
  const pieces = piecesOf(stages)
  const board: BoardTopic[] = []
  for (const t of arrangement?.topics ?? []) {
    const points = t.points.map((ref) => pieces.get(ref)).filter((p) => p !== undefined)
    const own = t.ref ? pieces.get(t.ref) : undefined
    board.push({ topic: t.topic, conclusion: { text: t.text, t: t.t ?? points.at(-1)?.point.t, unverified: t.unverified }, ref: own?.ref, points, last: Math.max(0, ...[own, ...points].map((p) => p?.stage ?? 0)), brief: t.brief, table: t.table })
  }
  const arranged = new Set(arrangement?.stages)
  for (const s of stages) {
    if (arranged.has(s.index)) continue
    s.content!.paragraphs.forEach((p: SummaryParagraph, i) => {
      const own = pieces.get(`${s.index}.${i}`)!
      const points = (p.points ?? []).map((_, k) => pieces.get(`${s.index}.${i}.${k}`)!)
      const entry = board.find((b) => sameTopic(b.topic, p.topic))
      if (!entry) {
        board.push({ topic: p.topic, conclusion: own.point, ref: own.ref, points, last: s.index })
        return
      }
      const replaced = entry.ref ? pieces.get(entry.ref) : undefined
      entry.conclusion = own.point
      entry.ref = own.ref
      // A replaced conclusion is what was said at the time: it stays, as a point.
      entry.points = [...(replaced ? [replaced] : []), ...entry.points, ...points]
      entry.last = s.index
      entry.points = byTime(entry.points)
      // Written before this stage, they may say what no longer holds.
      entry.brief = entry.table = undefined
    })
  }
  return board
}

/** The points to show under a topic's conclusion: those that neither it nor another point says word for word. */
export function shownPoints(entry: BoardTopic): Piece[] {
  const own = clauses(entry.conclusion.text)
  const all = entry.points.map((piece) => ({ piece, text: clauses(piece.point.text) })).filter(({ text }) => !own.includes(text))
  // Of two that say the same the first stays; one that says more stays whichever comes first.
  return all.filter(({ text }, i) => !all.some((other, k) => k !== i && other.text.includes(text) && (other.text !== text || k < i))).map((x) => x.piece)
}

/** Everything a topic holds, for the model to sort: its points and, while it is a stage's own words, its conclusion. */
export function topicPieces(entry: BoardTopic): Piece[] {
  return entry.ref ? byTime([...entry.points, { ref: entry.ref, stage: entry.last, point: entry.conclusion }]) : entry.points
}

/** A topic as the model grouped it; `points` are refs, already translated from the short names the request used. */
export interface ProposedTopic {
  topic: string
  text: string
  points: string[]
  brief?: string
  table?: Omit<TopicTable, "unverified">
}

/** Whether a piece is a conclusion a stage gave, not one of its points: "4.0", not "4.0.2". */
export const isConclusion = (ref: string): boolean => ref.split(".").length === 2

/** Most columns that fit the width of a note. */
const MAX_COLUMNS = 6

/** The figures in a text that its sources do not have. */
export type MissingFigures = (text: string, sources: string[]) => string[]

/** A table worth showing: rows and columns that say nothing are gone, and at least two things are left to compare, mostly filled in. */
function usefulTable(table: ProposedTopic["table"]): ProposedTopic["table"] {
  if (!table) return undefined
  const rows = table.rows.map((row) => table.columns.map((_, i) => row[i] ?? "")).filter((row) => row[0] && row.slice(1).some(Boolean))
  const used = table.columns.map((_, i) => i).filter((i) => rows.some((row) => row[i]))
  const cells = rows.flatMap((row) => used.slice(1).map((i) => row[i]))
  if (rows.length < 2 || used.length < 2 || used.length > MAX_COLUMNS || cells.filter(Boolean).length * 2 < cells.length) return undefined
  return { columns: used.map((i) => table.columns[i]), rows: rows.map((row) => used.map((i) => row[i])) }
}

/**
 * The model's grouping made whole: a point named twice stays where it was first, one it left out goes where most points of its topic
 * went, a topic without points is dropped. Every ref is stored, also of points that will not show. A conclusion must take its figures
 * from the points under it; otherwise the latest conclusion the stages gave stands. In the brief and the table a figure no point of the meeting has is marked.
 */
export function acceptArrangement(proposed: ProposedTopic[], board: BoardTopic[], missing: MissingFigures): Omit<TopicArrangement, "stages"> | undefined {
  const home = new Map(board.flatMap((entry) => topicPieces(entry).map((piece) => [piece.ref, { entry, piece }] as const)))
  const placed = new Set<string>()
  const groups = proposed
    .map((p) => ({ ...p, refs: p.points.filter((ref) => home.has(ref) && !placed.has(ref) && placed.add(ref)) }))
    .filter((g) => g.refs.length > 0)
  if (groups.length === 0) return undefined
  for (const entry of board) {
    const left = topicPieces(entry).map((p) => p.ref).filter((ref) => !placed.has(ref))
    if (left.length === 0) continue
    const share = (g: { refs: string[] }) => g.refs.filter((ref) => home.get(ref)!.entry === entry).length
    const target = groups.reduce((best, g) => (share(g) > share(best) ? g : best))
    if (share(target) > 0) target.refs.push(...left)
    else groups.push({ topic: entry.topic, text: entry.conclusion.text, points: [], refs: left })
  }
  const pieces = [...home.values()].map((h) => h.piece.point)
  const said = pieces.map((p) => p.text)
  const doubted = new Set(pieces.flatMap((p) => p.unverified))
  return {
    topics: groups.map((g) => {
      const from = g.refs.map((ref) => home.get(ref)!)
      const latest = from.reduce((a, b) => (b.entry.last > a.entry.last ? b : a)).entry
      const topic = g.topic || latest.topic
      if (from.length === 1) {
        const { ref, point } = from[0].piece
        return { topic, text: point.text, t: point.t, unverified: point.unverified, ref, points: [] }
      }
      const texts = from.map((f) => f.piece.point.text)
      const taken = !!g.text && missing(g.text, texts).length === 0
      const text = taken ? g.text : latest.conclusion.text
      // A doubtful figure stays doubtful when the conclusion repeats it.
      const unverified = [...new Set([...from.flatMap((f) => f.piece.point.unverified), ...latest.conclusion.unverified])]
      // The points may be split between topics otherwise than the text drew on them: a figure from another topic was still said.
      const doubts = (written: string) => [...new Set([...unverified, ...missing(written, texts).filter((n) => doubted.has(n) || missing(n, said).length > 0)])]
      // The brief goes on from the model's own conclusion; under another one the topic shows its name and points instead.
      const brief = taken ? g.brief : undefined
      const table = brief ? usefulTable(g.table) : undefined
      return {
        topic,
        text,
        unverified,
        points: byTime(from.map((f) => f.piece)).map((p) => p.ref),
        ...(brief && { brief: { text: brief, unverified: doubts(brief) } }),
        ...(table && { table: { ...table, unverified: doubts([table.columns, ...table.rows].flat().join("\n")) } }),
      }
    }),
  }
}

/** Topics of the board that belong together, by their place on it. */
export interface ProposedJoin {
  topic: string
  text: string
  from: number[]
}

/**
 * The board with topics joined that the model put together, while the meeting runs. A topic that joins no other stays word for word,
 * also when the model renamed it: a reader who looks for it finds it as it was. Undefined when that leaves no fewer topics.
 */
export function joinTopics(proposed: ProposedJoin[], board: BoardTopic[], missing: MissingFigures): Omit<TopicArrangement, "stages"> | undefined {
  const taken = new Set<number>()
  const joins = proposed.map((p) => ({ ...p, from: p.from.filter((i) => board[i] && !taken.has(i) && taken.add(i)) })).filter((p) => p.from.length > 1)
  if (joins.length === 0) return undefined
  const topics = board.flatMap((entry, i): TopicArrangement["topics"] => {
    const join = joins.find((j) => j.from.includes(i))
    if (!join) {
      const { text, t, unverified } = entry.conclusion
      return [{ topic: entry.topic, text, t, unverified, ref: entry.ref, points: entry.points.map((p) => p.ref), ...(entry.brief && { brief: entry.brief }), ...(entry.table && { table: entry.table }) }]
    }
    // The joined topic stands where the first of its parts stood.
    if (Math.min(...join.from) !== i) return []
    const parts = join.from.map((k) => board[k])
    return acceptArrangement([{ topic: join.topic, text: join.text, points: parts.flatMap((p) => topicPieces(p).map((piece) => piece.ref)) }], parts, missing)?.topics ?? []
  })
  return { topics }
}
