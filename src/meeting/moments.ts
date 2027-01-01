// The moment of a meeting that something in its note is about. Shorthand repeats the words and above all the figures that were said,
// so the stretch of transcript that shares the most telling ones is it; when the words were typed narrows that down, and is all there
// is to go by for a line in the user's own words. Measured on the author's notes whose typing times are known from backups: a match
// of SURE or better is right 19 times in 20, one between MAYBE and SURE 3 times in 4, and below that it is chance.
import { spokenNumbers } from "../llm/spokenNumbers.ts"
import type { AudioSegment, Utterance } from "./types.ts"

export interface Moment {
  atMs: number
  /** "words": the words were found. "maybe": the closest match, which may be another one. "typed": only when it was written is known. */
  by: "words" | "maybe" | "typed"
  score: number
}

/** A statement is noted from what was said in about this long. */
const SPAN_MS = 45_000
/** Two matches further apart than this are different moments. */
const APART_MS = 90_000
const SURE = 0.35
const SURE_MARGIN = 0.08
const MAYBE = 0.2
/** Notes lag behind speech: what is written down was said up to this long before, seldom later. */
const LAG_MS = 120_000
const LEAD_MS = 10_000
/** Where to start listening when only the time of writing is known. */
const TYPED_BACK_MS = 20_000

const DIGITS: Record<string, string> = { 零: "0", 〇: "0", 一: "1", 二: "2", 两: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9" }
const TOKEN = /\d+(?:\.\d+)?|[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

/** One figure, word or pair of characters of a text, and where it is; figures said digit by digit compare equal to written ones. */
function* terms(text: string): Generator<[term: string, from: number, to: number]> {
  // Character by character, so positions hold for the text as it is shown.
  const plain = text.replace(/[零〇一二两三四五六七八九]/g, (c) => DIGITS[c]).replace(/点(?=\d)/g, ".").replace(/[A-Z]/g, (c) => c.toLowerCase())
  for (const match of plain.matchAll(TOKEN)) {
    const [word] = match
    const at = match.index
    if (/^\d/.test(word) || !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(word)) {
      if (word.length > 1 || /\d/.test(word)) yield [word, at, at + word.length]
    } else for (let i = 0; i + 1 < word.length; i++) yield [word.slice(i, i + 2), at + i, at + i + 2]
  }
}

const termsOf = (text: string) => new Set([...terms(text)].map(([term]) => term))

const known = new WeakMap<Utterance, { text: string; terms: Set<string> }>()
function termsSaid(u: Utterance): Set<string> {
  let entry = known.get(u)
  if (entry?.text !== u.text) known.set(u, (entry = { text: u.text, terms: new Set([...termsOf(u.text), ...spokenNumbers(u.text)]) }))
  return entry.terms
}

/** What a note line says, without embeds and the addresses of links, whose letters are nobody's words. */
const wording = (text: string) => text.replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\]\([^)]*\)|https?:\/\/\S+/g, " ")

/** Where a statement starts and ends around `at`: a sentence of the line, or the whole line when that says too little to go by. */
export function statementAt(text: string, at: number): { from: number; to: number } {
  const from = text.lastIndexOf("\n", at - 1) + 1
  const end = text.indexOf("\n", at)
  const to = end < 0 ? text.length : end
  let start = from
  for (const match of text.slice(from, to).matchAll(/[。；;！!？?]+|\.(?=\s)/g)) {
    const stop = from + match.index + match[0].length
    // The cursor behind a full stop is still at the sentence it ends.
    if (stop >= at) return termsOf(wording(text.slice(start, stop))).size >= 2 ? { from: start, to: stop } : { from, to }
    start = stop
  }
  // Behind the last full stop and before nothing but spaces, the sentence before is meant; the line says it all the same.
  return termsOf(wording(text.slice(start, to))).size >= 2 ? { from: start, to } : { from, to }
}

/** The moment `text` is about; `typed` is when it was written down, if that is known. Undefined when neither says anything. */
export function findMoment(text: string, said: readonly Utterance[], typed?: number): Moment | undefined {
  const wanted = [...termsOf(wording(text))]
  const sets = said.map(termsSaid)
  const weight = new Map(wanted.map((term) => [term, Math.log(1 + said.length / Math.max(1, sets.filter((s) => s.has(term)).length))]))
  const total = [...weight.values()].reduce((sum, w) => sum + w, 0)
  const scores = said.map((u, i) => {
    let score = 0
    const left = new Set(wanted)
    for (let j = i; j < said.length && said[j].startMs < u.startMs + SPAN_MS && left.size; j++) {
      // Nearer counts more, so the stretch starts where the words do.
      const near = 1 - ((said[j].startMs - u.startMs) / SPAN_MS) * 0.3
      for (const term of left) {
        if (!sets[j].has(term)) continue
        left.delete(term)
        score += weight.get(term)! * near
      }
    }
    return total ? score / total : 0
  })
  const best = (from = -Infinity, to = Infinity) => scores.reduce((b, s, i) => (said[i].startMs >= from && said[i].startMs <= to && s > (scores[b] ?? 0) ? i : b), -1)
  // A lone word is no evidence, wherever it turns up.
  const enough = wanted.length >= 2 || /\d{2}/.test(wanted[0] ?? "")
  const i = enough ? best() : -1
  if (typed !== undefined && enough) {
    const near = best(typed - LAG_MS, typed + LEAD_MS)
    // Near in time beats a like match elsewhere, not a clearly better one: a recap names what was said an hour before.
    if (near >= 0 && scores[near] >= MAYBE && scores[i] - scores[near] < SURE) return { atMs: said[near].startMs, by: "words", score: scores[near] }
  }
  if (i >= 0) {
    const rival = Math.max(0, ...scores.filter((_, j) => Math.abs(said[j].startMs - said[i].startMs) > APART_MS))
    const sure = scores[i] >= SURE && scores[i] - rival >= SURE_MARGIN
    if (sure || (typed === undefined && scores[i] >= MAYBE)) return { atMs: said[i].startMs, by: sure ? "words" : "maybe", score: scores[i] }
  }
  return typed === undefined ? undefined : { atMs: Math.max(0, typed - TYPED_BACK_MS), by: "typed", score: 0 }
}

/** The parts of a sentence that the note has too, for the eye to find them. */
export function sharedParts(note: string, sentence: string): [from: number, to: number][] {
  const wanted = termsOf(wording(note))
  const parts: [number, number][] = []
  for (const [term, from, to] of terms(sentence)) {
    if (!wanted.has(term)) continue
    const last = parts[parts.length - 1]
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else parts.push([from, to])
  }
  return parts
}

/** When an image was pasted, which Obsidian puts in its name ("Pasted image 20261020090130.png"), if a recording was running then. */
export function pastedAt(text: string, segments: readonly AudioSegment[]): number | undefined {
  const m = /!\[\[[^\]]*?(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.\w+/.exec(text)
  if (!m) return undefined
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number)
  const at = new Date(year, month - 1, day, hour, minute, second).getTime()
  for (const s of segments) {
    const into = at - Date.parse(s.startedAt)
    if (into >= 0 && into <= s.durationMs) return s.startMs + into
  }
  return undefined
}
