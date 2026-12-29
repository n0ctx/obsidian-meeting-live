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
  points: Piece[]
  /** The last stage that moved it. */
  last: number
}

export const isTopicStage = (s: SummaryRecord): boolean => s.status === "done" && s.content?.layout === "topics"

const nameKey = (topic: string) => topic.toLowerCase().replace(/[\s\p{P}]/gu, "")

const NEGATION = /[不没未无非否]|\b(?:not?|never|without)\b|n't/i

/** What a text says, as comparable bits: pairs of Han characters, words, numbers. */
function bits(text: string): string[] {
  const found: string[] = text.toLowerCase().match(/[a-z][a-z'-]*|\d+(?:[.,]\d+)*/g) ?? []
  for (const run of text.match(/[\u3400-\u9fff]+/g) ?? []) {
    if (run.length === 1) found.push(run)
    for (let i = 0; i + 1 < run.length; i++) found.push(run.slice(i, i + 2))
  }
  return found
}

/** Whether `others` already say what `text` says: most of its words, and every number and negation in it. */
export function covered(text: string, others: string[], share = 0.25): boolean {
  const said = new Set(others.flatMap(bits))
  const own = bits(text)
  const missing = own.filter((b) => !said.has(b))
  return missing.length <= own.length * share && !missing.some((b) => /\d/.test(b) || NEGATION.test(b))
}

function byTime(points: Piece[]): Piece[] {
  let last = -Infinity
  return points
    .map((piece, i) => ({ piece, i, at: (last = piece.point.t ?? last) }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.piece)
}

/** A conclusion that has been replaced stays as a point of its topic, unless what is there says it already. */
function keepReplaced(entry: BoardTopic, replaced: Piece | undefined): void {
  if (replaced && !covered(replaced.point.text, [entry.conclusion.text, ...entry.points.map((p) => p.point.text)])) entry.points.push(replaced)
}

/** The points without those another point of the topic says too: a stage does not see the points before it and may note one again. */
function distinct(points: Piece[]): Piece[] {
  const kept = [...points]
  for (let i = kept.length - 1; i >= 0; i--) if (kept.some((other, k) => k !== i && covered(kept[i].point.text, [other.point.text], 0.1))) kept.splice(i, 1)
  return kept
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
    board.push({ topic: t.topic, conclusion: { text: t.text, t: t.t, unverified: t.unverified }, ref: own?.ref, points, last: Math.max(0, ...[own, ...points].map((p) => p?.stage ?? 0)) })
  }
  const arranged = new Set(arrangement?.stages)
  for (const s of stages) {
    if (arranged.has(s.index)) continue
    s.content!.paragraphs.forEach((p: SummaryParagraph, i) => {
      const own = pieces.get(`${s.index}.${i}`)!
      const points = (p.points ?? []).map((_, k) => pieces.get(`${s.index}.${i}.${k}`)!)
      const entry = board.find((b) => nameKey(b.topic) === nameKey(p.topic))
      if (!entry) {
        board.push({ topic: p.topic, conclusion: own.point, ref: own.ref, points, last: s.index })
        return
      }
      const replaced = entry.ref ? pieces.get(entry.ref) : undefined
      entry.conclusion = own.point
      entry.ref = own.ref
      entry.points.push(...points)
      entry.last = s.index
      keepReplaced(entry, replaced)
      entry.points = byTime(entry.points)
    })
  }
  for (const entry of board) entry.points = distinct(entry.points)
  return board
}

/** Everything a topic holds, for the model to sort: its points, and its conclusion when the points do not say it. */
export function topicPieces(entry: BoardTopic): Piece[] {
  if (!entry.ref || covered(entry.conclusion.text, entry.points.map((p) => p.point.text))) return entry.points
  return byTime([...entry.points, { ref: entry.ref, stage: entry.last, point: entry.conclusion }])
}

/** A topic as the model grouped it; `points` are refs, already translated from the short names the request used. */
export interface ProposedTopic {
  topic: string
  text: string
  points: string[]
}

/**
 * The model's grouping made whole: a point named twice stays where it was first, one it left out goes where most points of its topic
 * went, a topic without points is dropped. A conclusion must take its figures from the points under it (`trusted`); otherwise the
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
      // A stage's conclusion sorted in as a point goes again once the new conclusion says it.
      const isConclusion = (ref: string) => ref.split(".").length === 2
      const points = byTime(from.map((f) => f.piece)).filter((p, _, all) => !isConclusion(p.ref) || !covered(p.point.text, [text, ...all.filter((o) => o !== p && !isConclusion(o.ref)).map((o) => o.point.text)]))
      return { topic, text, unverified, points: points.map((p) => p.ref) }
    }),
  }
}
