import assert from "node:assert/strict"
import { test } from "node:test"
import { ownText, trackTyping, typedAt, type TypedRun } from "../src/meeting/noteTimes.ts"

const NOTE = `---
公司: 甲
---
背景说明
### 录音
\`\`\`meeting-live
id: m-20261027-abc123
\`\`\`

%% meeting-live-summary m-20261027-abc123 %%

### 收入
AI 写的

%% /meeting-live-summary m-20261027-abc123 %%
会后补充
`

test("only what the user wrote counts, and offsets of the note find their place in it", () => {
  const own = ownText(NOTE)
  assert.equal(own.text, "背景说明\n\n会后补充\n\n")
  assert.equal(own.at(NOTE.indexOf("说明")), 2)
  assert.equal(own.text.slice(own.at(NOTE.indexOf("补充"))!).startsWith("补充"), true)
  for (const other of ["甲", "录音", "m-2026", "AI 写的"]) assert.equal(own.at(NOTE.indexOf(other)), undefined, other)
  assert.equal(ownText(NOTE.replace(/\n/g, "\r\n")).text, own.text, "a note with Windows line ends reads the same")
})

test("the plugin rewriting its summary or card changes nothing in the user's text", () => {
  assert.equal(ownText(NOTE.replace("AI 写的", "AI 又写了很多\n\n- 要点")).text, ownText(NOTE).text)
})

test("text has the time it was typed; what was there before the meeting has none", () => {
  let runs: TypedRun[] = trackTyping([], "问题一：\n问题二：\n", null)
  runs = trackTyping(runs, "问题一：三亿\n问题二：\n", 60_000)
  runs = trackTyping(runs, "问题一：三亿\n问题二：明年上市\n", 300_000)
  const text = runs.map((r) => r[1]).join("")
  assert.equal(text, "问题一：三亿\n问题二：明年上市\n")
  const at = (part: string) => typedAt(runs, text.indexOf(part), text.indexOf(part) + part.length)
  assert.equal(at("三亿"), 60_000)
  assert.equal(at("明年上市"), 300_000)
  assert.equal(at("问题一"), undefined)
})

test("a later correction keeps the time of the sentence around it", () => {
  let runs: TypedRun[] = trackTyping([], "订了四千个零件\n", 100_000)
  runs = trackTyping(runs, "订了4000个零件\n第二行\n", 900_000)
  assert.equal(typedAt(runs, 0, 9), 100_000)
  assert.equal(typedAt(runs, 10, 13), 900_000)
})

test("edits in several places at once, long after, lose only the times of what changed", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `第${i}件事情说的是编号${i * 7}的项目`)
  let runs: TypedRun[] = []
  lines.forEach((_, i) => (runs = trackTyping(runs, lines.slice(0, i + 1).join("\n"), i * 60_000)))
  const edited = ["新开头", ...lines.slice(0, 20), "中间插入", ...lines.slice(21), "结尾"].join("\n")
  const now = trackTyping(runs, edited, null)
  assert.equal(now.map((r) => r[1]).join(""), edited)
  for (const i of [0, 10, 19, 21, 39]) assert.equal(typedAt(now, edited.indexOf(lines[i]), edited.indexOf(lines[i]) + lines[i].length), i * 60_000, lines[i])
  assert.equal(typedAt(now, 0, 3), undefined)
})

test("a very long note changed at both ends is compared quickly and keeps its times", () => {
  const long = Array.from({ length: 4000 }, (_, i) => `line ${i} of a long pasted document`).join("\n")
  const runs = trackTyping([], `a\n${long}\nb`, 5_000)
  const started = performance.now()
  const now = trackTyping(runs, `first\n${long}\nlast`, 900_000)
  assert.ok(performance.now() - started < 1000)
  const at = now.map((r) => r[1]).join("").indexOf("line 2000 ")
  assert.equal(typedAt(now, at, at + 20), 5_000)
})

test("steady typing is kept in few stretches", () => {
  let runs: TypedRun[] = []
  let text = ""
  for (let i = 0; i < 300; i++) runs = trackTyping(runs, (text += "字"), i * 2000)
  assert.ok(runs.length <= 61, String(runs.length))
  assert.equal(typedAt(runs, 150, 151), 300_000)
})

test("moving or indenting part of a long note keeps the times of its lines", () => {
  const lines = Array.from({ length: 150 }, (_, i) => `- 第${i}条说的是编号${i * 7}的项目和它的进展`)
  const runs = trackTyping([], lines.join("\n"), 1000)
  for (const next of [[...lines.slice(5), ...lines.slice(0, 5)], lines.map((line) => `\t${line}`)]) {
    const now = trackTyping(runs, next.join("\n"), 900_000)
    assert.equal(now.map((r) => r[1]).join(""), next.join("\n"))
    const kept = now.reduce((n, [at, text]) => n + (at === 1000 ? text.length : 0), 0)
    assert.ok(kept > next.join("\n").length * 0.9, String(kept))
  }
})

test("a typo put right during the meeting does not date a line written before it", () => {
  const runs = trackTyping(trackTyping([], "会前写的一行背景资料，有个错字\n", null), "会前写的一行背景资料，有个别字\n", 600_000)
  assert.equal(typedAt(runs, 0, 15), undefined)
})

test("a short answer behind a long prepared question has its time; two characters put right inside the line do not", () => {
  const question = "1、今年预计的营业收入是多少，同比增长如何："
  const asked = trackTyping([], `${question}\n`, null)
  for (const answer of ["三亿", "三亿。"]) assert.equal(typedAt(trackTyping(asked, `${question}${answer}\n`, 600_000), 0, question.length + answer.length), 600_000)
  assert.equal(typedAt(trackTyping(asked, `${question.replace("预计", "估算")}\n`, 600_000), 0, question.length), undefined)
})
