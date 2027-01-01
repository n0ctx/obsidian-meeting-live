// When each stretch of the user's own text went into the note, on the meeting's timeline. The note itself carries no trace of it: the
// times sit in meeting.json next to the text they belong to, and are laid over the note as it reads now by comparing the two texts,
// so editing, moving around and syncing the note later cost only the times of what was changed.
import { isCardHeading, summaryRegions } from "./noteSummary.ts"

/** A stretch of the user's text and when it was typed; null when that was before the meeting or while nothing was recorded. */
export type TypedRun = [atMs: number | null, text: string]

/** Text typed within this long of a stretch's start belongs to it: a note is saved every few characters. */
const RUN_MS = 10_000
/** Shorter matches between two versions of a text are coincidence, not text that stayed. */
const MIN_BLOCK = 3
/** Beyond this many comparisons a changed stretch counts as new; whole lines in it have been matched by then. */
const MAX_CELLS = 4_000_000

/** What the user wrote in a note, without properties, meeting cards and what the plugin writes, and where each part of it starts. */
export interface OwnText {
  text: string
  /** Where the user's text holds what is at `offset` of the note; undefined inside anything else. */
  at(offset: number): number | undefined
}

export function ownText(note: string): OwnText {
  const lines = note.split("\n")
  const mine = lines.map(() => true)
  const drop = (from: number, to: number) => mine.fill(false, from, to + 1)
  if (/^---\r?$/.test(lines[0])) {
    const end = lines.findIndex((line, i) => i > 0 && /^---[ \t]*\r?$/.test(line))
    if (end > 0) drop(0, end)
  }
  for (const span of summaryRegions(lines.map((line) => line.replace(/\r$/, "")))) drop(span.start, span.end)
  for (let i = 0; i < lines.length; i++) {
    const fence = /^(`{3,}|~{3,})meeting-live/.exec(lines[i])
    if (!fence || !mine[i]) continue
    const end = lines.findIndex((line, j) => j > i && line.trim() === fence[1])
    if (i > 0 && isCardHeading(lines[i - 1].replace(/\r$/, ""), lines[i].replace(/\r$/, ""))) mine[i - 1] = false
    drop(i, end < 0 ? i : end)
  }
  const starts: { note: number; own: number; length: number }[] = []
  let text = ""
  let offset = 0
  lines.forEach((line, i) => {
    if (mine[i]) {
      const kept = line.replace(/\r$/, "")
      starts.push({ note: offset, own: text.length, length: kept.length })
      text += `${kept}\n`
    }
    offset += line.length + 1
  })
  return {
    text,
    at: (at) => {
      const line = starts.find((s) => at >= s.note && at <= s.note + s.length)
      return line && line.own + at - line.note
    },
  }
}

type Block = [from: number, to: number, length: number]

/** The longest stretch two texts share. */
function longestShared(a: string, b: string): Block {
  let best: Block = [0, 0, 0]
  let previous = new Uint32Array(b.length + 1)
  let row = new Uint32Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      row[j] = a[i - 1] === b[j - 1] ? previous[j - 1] + 1 : 0
      if (row[j] > best[2]) best = [i - row[j], j - row[j], row[j]]
    }
    ;[previous, row] = [row, previous]
  }
  return best
}

/** What a line says, without its indent and list mark, which change when a list is moved or nested. */
const LINE_MARK = /^\s*(?:(?:[-*+>]|\d+[.)])\s+)?(?:\[.\]\s+)?/

/** The lines that both texts have exactly once, as many as keep their order: cheap places to split long texts that differ at both ends. */
function sharedLines(a: string, b: string): Block[] {
  const once = (text: string) => {
    const at = new Map<string, number>()
    let offset = 0
    for (const line of text.split("\n")) {
      const said = line.replace(LINE_MARK, "")
      at.set(said, at.has(said) ? -1 : offset + line.length - said.length)
      offset += line.length + 1
    }
    return at
  }
  const there = once(b)
  const pairs: Block[] = []
  for (const [line, from] of once(a)) {
    const to = there.get(line)
    if (line.length >= MIN_BLOCK && from >= 0 && to !== undefined && to >= 0) pairs.push([from, to, line.length])
  }
  // The longest run of them in order: ends[n] is the pair that ends the best run of n + 1.
  const ends: number[] = []
  const before: number[] = []
  pairs.forEach(([, to], i) => {
    const longer = ends.findIndex((end) => pairs[end][1] >= to)
    const n = longer < 0 ? ends.length : longer
    before[i] = n ? ends[n - 1] : -1
    ends[n] = i
  })
  const kept: Block[] = []
  for (let i = ends.at(-1) ?? -1; i >= 0; i = before[i]) kept.unshift(pairs[i])
  return kept
}

/** The stretches of `a` that `b` still has, in order. */
function sharedBlocks(a: string, b: string): Block[] {
  const blocks: Block[] = []
  const work: [number, number, number, number][] = [[0, a.length, 0, b.length]]
  while (work.length) {
    let [a0, a1, b0, b1] = work.pop()!
    let n = 0
    while (a0 + n < a1 && b0 + n < b1 && a[a0 + n] === b[b0 + n]) n++
    if (n) blocks.push([a0, b0, n])
    a0 += n
    b0 += n
    n = 0
    while (a1 - n > a0 && b1 - n > b0 && a[a1 - n - 1] === b[b1 - n - 1]) n++
    if (n) blocks.push([a1 - n, b1 - n, n])
    a1 -= n
    b1 -= n
    if (a0 === a1 || b0 === b1) continue
    const [restA, restB] = [a.slice(a0, a1), b.slice(b0, b1)]
    const anchors = restA.length * restB.length > MAX_CELLS ? sharedLines(restA, restB) : [longestShared(restA, restB)].filter((block) => block[2] >= MIN_BLOCK)
    if (!anchors.length) continue
    let [x, y] = [a0, b0]
    for (const [from, to, length] of anchors) {
      blocks.push([a0 + from, b0 + to, length])
      work.push([x, a0 + from, y, b0 + to])
      ;[x, y] = [a0 + from + length, b0 + to + length]
    }
    work.push([x, a1, y, b1])
  }
  return blocks.sort((p, q) => p[1] - q[1])
}

/** The runs of the text as it is now: what was there keeps its time, what is new gets `atMs`. The same runs when the text is the same. */
export function trackTyping(runs: TypedRun[], text: string, atMs: number | null): TypedRun[] {
  const before = runs.map((r) => r[1]).join("")
  if (before === text) return runs
  const next: TypedRun[] = []
  const add = (at: number | null, part: string) => {
    if (!part) return
    const last = next[next.length - 1]
    if (last && (last[0] === at || (last[0] !== null && at !== null && at >= last[0] && at - last[0] < RUN_MS))) last[1] += part
    else next.push([at, part])
  }
  let done = 0
  for (const [from, to, length] of sharedBlocks(before, text)) {
    add(atMs, text.slice(done, to))
    let start = 0
    for (const [at, part] of runs) {
      const end = start + part.length
      if (end > from && start < from + length) add(at, part.slice(Math.max(0, from - start), from + length - start))
      start = end
    }
    done = to + length
  }
  add(atMs, text.slice(done))
  return next
}

/**
 * When most of the text between two offsets was typed; undefined when none of it has a time, or
 * only a correction inside an older line does. A short answer behind a question prepared beforehand counts.
 */
export function typedAt(runs: readonly TypedRun[], from: number, to: number): number | undefined {
  const parts: { at: number; n: number }[] = []
  let start = 0
  for (const [at, part] of runs) {
    const n = Math.min(to, start + part.length) - Math.max(from, start)
    if (at !== null && n > 0) parts.push({ at, n })
    start += part.length
  }
  parts.sort((a, b) => a.at - b.at)
  const timed = parts.reduce((sum, p) => sum + p.n, 0)
  if (timed * 5 < to - from) {
    const text = runs.map((r) => r[1]).join("")
    let end = 0
    let last = from
    for (const [at, part] of runs) {
      end += part.length
      if (at !== null && end > from && end - part.length < to) last = Math.min(end, to)
    }
    if (timed < 2 || !/^[\s\p{P}]*$/u.test(text.slice(last, to))) return undefined
  }
  let half = timed / 2
  return parts.find((p) => (half -= p.n) <= 0)?.at
}
