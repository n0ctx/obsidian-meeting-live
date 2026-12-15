// What an edit of a transcript line says was misheard: `兰箭的进展` edited to `蓝箭的进展` gives 兰箭→蓝箭. Only words that were replaced
// count. A word that was added or removed, a changed number and a sentence that was rewritten say nothing about the rest of the meeting.
// The result is offered to the user, never applied on its own: 今天→明天 is right for one line and wrong for the others.
import { NOT_A_WORD, type Correction } from "./corrections.ts"

/** A stretch of the old text (`a`) that became a stretch of the new one (`b`), as offsets in characters. */
interface Change {
  aFrom: number
  aTo: number
  bFrom: number
  bTo: number
}

/** Past this many character comparisons a line is not compared: it would hold up the interface. */
const MAX_CELLS = 250_000
/** More replaced stretches than this is a rewritten sentence. */
const MAX_CHANGES = 4
/** A longer replaced stretch of Chinese is a rewritten phrase, not a word. */
const MAX_HAN = 5
/** How far a name is followed to each side of the changed characters. */
const REACH = 2

const HAN = /\p{Script=Han}/u
const LATIN = /\p{Script=Latin}/u
const NUMBER = /^[\d０-９零〇一二两三四五六七八九十百千万亿.,%\s]+$/
/** Characters that stand alone as words next to a name, so they are not taken for part of it. */
const STANDALONE = new Set("的地得了着过吗呢吧啊嗯哦呀是在有和与跟及或而但就都也还又再才只很太更最不没别把被给让叫请找去来到从对向往为由于以用按这那哪此每各某个位家次年月日我你他她它您咱说讲问谈聊看想要能会可应该做投买卖见等像比")

/** The stretches that differ, found through the longest common subsequence; undefined when the texts are too long to compare. */
function changes(a: string[], b: string[]): Change[] | undefined {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const rows = a.length - start - end
  const cols = b.length - start - end
  if (rows * cols > MAX_CELLS) return undefined
  const left = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1))
  for (let i = rows - 1; i >= 0; i--) for (let j = cols - 1; j >= 0; j--) left[i][j] = a[start + i] === b[start + j] ? left[i + 1][j + 1] + 1 : Math.max(left[i + 1][j], left[i][j + 1])
  const result: Change[] = []
  let i = 0
  let j = 0
  while (i < rows || j < cols) {
    if (i < rows && j < cols && a[start + i] === b[start + j]) {
      i++
      j++
      continue
    }
    const from = { i, j }
    while ((i < rows || j < cols) && !(i < rows && j < cols && a[start + i] === b[start + j])) {
      if (j >= cols || (i < rows && left[i + 1][j] >= left[i][j + 1])) i++
      else j++
    }
    result.push({ aFrom: start + from.i, aTo: start + i, bFrom: start + from.j, bTo: start + j })
  }
  return result
}

/**
 * Joins changes that only one Chinese character keeps apart: 科创板→青柠科技 is one word replaced, though both happen to have 科. A
 * character that stands alone as a word (兰箭和甲木) does keep two changes apart.
 */
function join(all: Change[], b: string[]): Change[] {
  const result: Change[] = []
  for (const change of all) {
    const last = result.at(-1)
    const between = last && b.slice(last.bTo, change.bFrom)
    if (last && between?.length === 1 && HAN.test(between[0]) && !STANDALONE.has(between[0])) Object.assign(last, { aTo: change.aTo, bTo: change.bTo })
    else result.push({ ...change })
  }
  return result
}

/** The words of a text as offsets in characters. A name the dictionary does not know comes out as single characters. */
function words(text: string): { from: number; to: number; text: string }[] {
  let at = 0
  return [...new Intl.Segmenter("zh", { granularity: "word" }).segment(text)].map(({ segment }) => {
    const from = at
    at += [...segment].length
    return { from, to: at, text: segment }
  })
}

/**
 * Where the word around a change begins and ends in the new text: the whole words it touches and, when that edge is a lone Chinese
 * character (a name the dictionary does not know), the lone characters next to it.
 */
function wordAround(list: ReturnType<typeof words>, change: Change): { from: number; to: number } {
  let first = list.findIndex((w) => w.to > change.bFrom)
  let last = list.findLastIndex((w) => w.from < Math.max(change.bTo, change.bFrom + 1))
  if (first < 0 || last < first) return { from: change.bFrom, to: change.bTo }
  const lone = (w: (typeof list)[number] | undefined) => !!w && w.to - w.from === 1 && HAN.test(w.text) && !STANDALONE.has(w.text)
  for (let n = 0; n < REACH && lone(list[first]) && lone(list[first - 1]); n++) first--
  for (let n = 0; n < REACH && lone(list[last]) && lone(list[last + 1]); n++) last++
  return { from: list[first].from, to: list[last].to }
}

/** Widens a change to the word around it. Between two changes the texts are the same, so both sides widen by the same amount. */
function widen(all: Change[], index: number, list: ReturnType<typeof words>): Change {
  const { from, to } = wordAround(list, all[index])
  let first = index
  let last = index
  while (first > 0 && from < all[first - 1].bTo) first--
  while (last < all.length - 1 && to > all[last + 1].bFrom) last++
  const bFrom = Math.min(from, all[first].bFrom)
  const bTo = Math.max(to, all[last].bTo)
  return { aFrom: all[first].aFrom - (all[first].bFrom - bFrom), aTo: all[last].aTo + (bTo - all[last].bTo), bFrom, bTo }
}

const isTerm = (text: string) => {
  const length = [...text].length
  return HAN.test(text) ? length >= 2 && length <= 12 : LATIN.test(text) && length >= 2 && length <= 40
}

/** The words an edit replaced, each with what it became, in the order they stand in the line. */
export function learnCorrections(before: string, after: string): Correction[] {
  const a = [...before]
  const b = [...after]
  const all = join(changes(a, b) ?? [], b)
  if (all.length === 0) return []
  const list = words(after)
  const merged: Change[] = []
  all.forEach((change, index) => {
    const old = a.slice(change.aFrom, change.aTo).join("")
    const next = b.slice(change.bFrom, change.bTo).join("")
    if (NUMBER.test(old) && NUMBER.test(next)) return
    // 他→她, 的→得: right in this sentence only.
    if ([...old, ...next].every((ch) => STANDALONE.has(ch))) return
    if ([old, next].some((text) => HAN.test(text) && [...text].length > MAX_HAN)) return
    const wide = widen(all, index, list)
    // Something only added or only removed is an edit of what was said, except inside a Latin word (Deep Seek → DeepSeek).
    if ((!old.trim() || !next.trim()) && !/^[\p{Script=Latin}\d .'&-]+$/u.test(b.slice(wide.bFrom, wide.bTo).join(""))) return
    const last = merged.at(-1)
    if (last && wide.bFrom < last.bTo) Object.assign(last, { aTo: Math.max(last.aTo, wide.aTo), bTo: Math.max(last.bTo, wide.bTo) })
    else merged.push(wide)
  })
  if (merged.length > MAX_CHANGES) return []
  const seen = new Set<string>()
  return merged.flatMap((change) => {
    const from = a.slice(change.aFrom, change.aTo).join("").trim()
    const to = b.slice(change.bFrom, change.bTo).join("").trim()
    if (from === to || seen.has(from) || !isTerm(from) || !isTerm(to) || NOT_A_WORD.test(from) || NOT_A_WORD.test(to)) return []
    seen.add(from)
    return [{ from, to }]
  })
}
