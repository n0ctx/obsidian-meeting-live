import assert from "node:assert/strict"
import { test } from "node:test"
import { findMoment, pastedAt, sharedParts, statementAt } from "../src/meeting/moments.ts"
import type { Utterance } from "../src/meeting/types.ts"

const say = (...texts: string[]): Utterance[] => texts.map((text, i) => ({ startMs: i * 60_000, endMs: i * 60_000 + 20_000, text }))
const FILLER = ["我们先介绍一下团队的情况。", "然后是产品这边的进展。", "嗯，这个我回去确认一下。", "市场上的竞争对手不多。", "南边的新仓库已经开工。"]
const SAID = say(...FILLER, "对，那个260万是我们门店系统升级的收入。", ...FILLER, "乙公司这次订了四五百台设备。", "上个季度的培训基本做完了。")

test("shorthand leads to the sentence it was taken from", () => {
  assert.deepEqual([findMoment("收入：门店系统升级260万", SAID)?.atMs, findMoment("收入：门店系统升级260万", SAID)?.by], [300_000, "words"])
})

test("figures said digit by digit match written ones", () => {
  const said = say(...FILLER, "他以前是三零二室的副主任。", ...FILLER)
  assert.equal(findMoment("302室的主任", said)?.atMs, 300_000)
  assert.equal(findMoment("估值17.6亿", say(...FILLER, "按十七点六，呃一七点六亿的估值。"))?.atMs, 300_000)
})

test("figures said as numbers match written ones", () => {
  assert.equal(findMoment("这次订单83件", say(...FILLER, "这次订单是四十件。", ...FILLER, "这次订单是八十三件。"))?.atMs, 660_000)
})

test("words said again and again are told apart by when the note was written", () => {
  const said = say(...FILLER, "明年开店目标两百家。", ...FILLER, ...FILLER, "明年开店目标两百家。")
  assert.equal(findMoment("明年开店目标两百家", said)?.by, "maybe")
  assert.deepEqual(findMoment("明年开店目标两百家", said, 16 * 60_000 + 40_000)?.atMs, 16 * 60_000)
  assert.deepEqual(findMoment("明年开店目标两百家", said, 5 * 60_000 + 40_000)?.by, "words")
})

test("a line in the user's own words leads to just before it was written, and nowhere when that is not known", () => {
  assert.deepEqual(findMoment("此人不可信", SAID, 200_000), { atMs: 180_000, by: "typed", score: 0 })
  assert.equal(findMoment("此人不可信", SAID), undefined)
  assert.deepEqual(findMoment("此人不可信", [], 5_000), { atMs: 0, by: "typed", score: 0 }, "a recording without a transcript too")
  assert.equal(findMoment("", SAID), undefined)
})

test("a sentence typed much later than it was said is still found by its words", () => {
  assert.equal(findMoment("门店系统升级收入260万", SAID, 900_000)?.atMs, 300_000)
})

test("one common word is no evidence; a figure of two digits or more is", () => {
  assert.equal(findMoment("设备", SAID), undefined)
  assert.equal(findMoment("260", SAID)?.atMs, 300_000)
})

test("English notes work the same", () => {
  const said = say("Let us start with the team.", "Gross margin came in at 42 percent this quarter.", "We will hire ten people.", "Any questions so far?")
  assert.equal(findMoment("Gross margin 42%", said)?.atMs, 60_000)
})

test("the cursor picks the sentence it is in; one too short to go by gives way to its line", () => {
  const line = "客流四百多人。新店月底开张。好。"
  const at = (offset: number) => {
    const { from, to } = statementAt(line, offset)
    return line.slice(from, to)
  }
  assert.equal(at(2), "客流四百多人。")
  assert.equal(at(7), "客流四百多人。", "right behind the full stop")
  assert.equal(at(9), "新店月底开张。")
  assert.equal(at(line.length), line)
  const english = "Revenue was 3.5 million. Hiring is slow."
  const { from, to } = statementAt(english, 15)
  assert.equal(english.slice(from, to), "Revenue was 3.5 million.")
})

test("what the sentence shares with the note is marked where it stands", () => {
  const sentence = "对，那个260万是我们门店系统升级的收入。"
  assert.deepEqual(sharedParts("门店系统升级260万", sentence).map(([from, to]) => sentence.slice(from, to)), ["260", "门店系统升级"])
})

test("a pasted image has the time its name carries, when a recording was running", () => {
  const startedAt = new Date(2026, 9, 20, 9, 0, 0).toISOString()
  const segments = [{ file: "a.ogg", format: "ogg" as const, startMs: 10_000, durationMs: 600_000, startedAt, sampleRate: 48000, channels: 1 }]
  assert.equal(pastedAt("![[Pasted image 20261020090130.png]]", segments), 100_000)
  assert.equal(pastedAt("![[Pasted image 20261020153000.png]]", segments), undefined)
  assert.equal(pastedAt("![[diagram.png]]", segments), undefined)
})

test("a recap leads to where its figures were said, not to a passing word near the time of writing", () => {
  const said = say("营收增长35%，毛利率42%。", ...FILLER, ...FILLER, "营收增长这块下次再说。")
  assert.equal(findMoment("营收增长35%，毛利率42%", said, 11 * 60_000 + 10_000)?.atMs, 0)
})
