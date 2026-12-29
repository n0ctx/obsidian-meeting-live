// The summary by topic. Each stage reports which topics it moved and what is new on them; here those reports become one entry per
// topic: where it stands now, and every point made on it. After the meeting the model may regroup the points (TopicArrangement); it
// only refers to them, so no point can get lost or reworded on the way.
import type { SummaryParagraph, SummaryPoint, SummaryRecord, TopicArrangement } from "./types.ts"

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
    board.push({ topic: t.topic, conclusion: { text: t.text, t: t.t ?? points.at(-1)?.point.t, unverified: t.unverified }, ref: own?.ref, points, last: Math.max(0, ...[own, ...points].map((p) => p?.stage ?? 0)) })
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
}

/**
 * The model's grouping made whole: a point named twice stays where it was first, one it left out goes where most points of its topic
 * went, a topic without points is dropped. Every ref is stored, also of points that will not show. A conclusion must take its figures from the points under it (`trusted`); otherwise the
 * latest conclusion the stages gave stands.
 */
export function acceptArrangement(proposed: ProposedTopic[], board: BoardTopic[], trusted: (text: string, sources: string[]) => boolean): Omit<TopicArrangement, "stages"> | undefined {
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
      const text = g.text && trusted(g.text, texts) ? g.text : latest.conclusion.text
      // A doubtful figure stays doubtful when the conclusion repeats it.
      const unverified = [...new Set([...from.flatMap((f) => f.piece.point.unverified), ...latest.conclusion.unverified])]
      return { topic, text, unverified, points: byTime(from.map((f) => f.piece)).map((p) => p.ref) }
    }),
  }
}
