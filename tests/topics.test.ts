import assert from "node:assert/strict"
import { test } from "node:test"
import { spokenNumbers } from "../src/llm/spokenNumbers.ts"
import { unverifiedNumbers } from "../src/llm/summary.ts"
import { acceptArrangement, joinTopics, repeated, shownPoints, topicBoard, topicPieces } from "../src/meeting/topics.ts"
import type { SummaryRecord, TopicArrangement } from "../src/meeting/types.ts"
import { fakeSession, meetingMeta, stage } from "./support/labelFixtures.ts"

const p = (text: string, t?: number, unverified: string[] = []) => ({ text, t, unverified })
type Report = [topic: string, text: string, t: number, ...points: [string, number][]]
const reports = (index: number, ...topics: Report[]): SummaryRecord =>
  stage(index, { utterances: topics.flatMap(([, , t, ...points]) => [t, ...points.map((x) => x[1])]), content: { title: "", layout: "topics", paragraphs: topics.map(([topic, text, t, ...points]) => ({ topic, ...p(text, t), points: points.map(([x, at]) => p(x, at)) })), todos: [], open: [] } })
const texts = (board: ReturnType<typeof topicBoard>) => board.map((b) => [b.topic, b.conclusion.text, ...shownPoints(b).map((x) => x.point.text)])
const missing = (text: string, sources: string[]) => unverifiedNumbers(text, sources.join("\n"))

test("figures said in words are found, in every form they are written in", () => {
  const cases: Record<string, string> = {
    五十人: "50", 零二星: "02 2", 一百二十天: "120", 两亿: "2", 三点二亿: "3.2", 百分之四十二: "42", 百分之百: "100", 三万五: "35000 3.5", 一千二: "1200", 一百零二: "102",
    一亿两千万: "1.2 12000", 一亿三千: "1.3", 三四十个: "30 40", 十五六个: "15 16", 五六个: "5 6", 二零二六年: "2026", 二六年: "2026", 一九年: "2019", 九九年: "1999", "28年": "2028", 八成: "80", 三成五: "35", 两年半: "2.5", 三点半: "3 30",
    零点八三: "0.83", 三千五百万: "3500 0.35", "1亿2000万": "1.2", 一百二三十: "120 130", 一万零五十: "10050", 两三千万: "2000 3000", 三点二十: "3 20", 一半: "50", 幺三八: "138", "二十，二百七十伏": "20 270", 二四二六年: "2024 2026", "二二、二三年": "2022 2023", 一万五: "1 5 1.5", 俩亿: "2", 一米八: "1.8", 三块五: "3.5", 八成五: "85", 三成不到: "30", 二三年: "2023", "1,200台三百": "300",
  }
  for (const [said, wanted] of Object.entries(cases)) for (const n of wanted.split(" ")) assert.ok(spokenNumbers(said).has(n), `${n} from ${said}: ${[...spokenNumbers(said)]}`)
})

test("figures that were not said stay in doubt", () => {
  assert.deepEqual(unverifiedNumbers("毛利率 45%", "毛利率百分之四十二"), ["45"])
  assert.deepEqual(unverifiedNumbers("120 天", "一百零二天"), ["120"])
  assert.deepEqual(unverifiedNumbers("50 人", "十五个人"), ["50"])
  assert.deepEqual(unverifiedNumbers("100 台", "百分之五，千万别，十分好，几十个，万一"), ["100"])
  assert.deepEqual(unverifiedNumbers("10 台", "十分好，几十个"), ["10"])
  assert.deepEqual(unverifiedNumbers("3.5 亿", "三万五千"), [])
  assert.deepEqual(unverifiedNumbers("2026 年", "用了二十六年"), ["2026"])
  for (const [figure, said] of [["350 台", "一共三百\n五号到"], ["25000", "预算两万 五个人"], ["12 个", "一二线城市"], ["35 年", "三五年"], ["2035 年", "三五年"], ["78 人", "七八个人"], ["80%", "八成是不来了"], ["1.5", "一大半"], ["1.5", "一半"]]) assert.equal(unverifiedNumbers(figure, said).length, 1, `${figure} from ${said}`)
  assert.deepEqual(unverifiedNumbers("6.5 亿", "三万五千"), ["6.5"])
})

test("stages that move a topic update its conclusion and add their points; what the old conclusion alone said stays", () => {
  const board = topicBoard([
    reports(1, ["付款", "首笔 25%，由甲方提出", 1000]),
    reports(2, ["交付", "年底前交付", 2000, ["分三批交付", 2100]], ["付款", "首笔提高到 30%", 3000, ["尾款在验收后付", 3100]]),
    reports(3, ["付 款", "首笔 30%，尾款在验收后付", 4000]),
  ])
  assert.deepEqual(texts(board), [
    // "尾款在验收后付" is in the conclusion already, word for word.
    ["付款", "首笔 30%，尾款在验收后付", "首笔 25%，由甲方提出", "首笔提高到 30%"],
    ["交付", "年底前交付", "分三批交付"],
  ])
  assert.deepEqual(board.map((b) => b.last), [3, 2])
})

test("only the same words are a repeat: a negation, a swapped figure, unit or party is something else", () => {
  assert.equal(repeated("首笔 30%", ["首笔30%，尾款在验收后付"]), true)
  assert.equal(repeated("Revenue is 3,000.", ["revenue is 3000; margin unclear"]), true)
  for (const [a, b] of [
    ["We will ship the hardware in March", "We will not ship the hardware in March"],
    ["对方同意延期交付", "对方不同意延期交付"],
    ["首期支付 70%，尾款支付 30%", "首期支付 30%，尾款支付 70%"],
    ["注册资本 3 亿元人民币", "注册资本 3 万元人民币"],
    ["乙公司向甲公司支付违约金", "甲公司向乙公司支付违约金"],
    ["Срок поставки март", "Срок поставки май"],
    ["납기는 3월", "납기는 5월"],
    ["毛利率 4%", "毛利率 4.5%"],
  ]) assert.deepEqual([repeated(a, [b]), repeated(b, [a])], [false, false], a)
})

const board = () =>
  topicBoard([
    reports(1, ["付款", "首笔 30%", 1000, ["首笔原为 25%", 1100], ["尾款在验收后付", 1200]], ["上市", "计划明年申报", 1500]),
    reports(2, ["付款条件", "验收以书面为准", 2000]),
  ])

test("the model's grouping cannot lose, repeat or invent a point", () => {
  const all = board().flatMap(topicPieces).map((x) => x.ref).sort()
  const accepted = acceptArrangement([
    { topic: "空", text: "没有要点", points: ["9.9"] },
    { topic: "付款与验收", text: "首笔 30%，尾款在书面验收后付", points: ["1.0.0", "1.0.0", "2.0"] },
    { topic: "重复", text: "又一次", points: ["2.0"] },
  ], board(), missing)!
  assert.deepEqual(accepted.topics.map((t) => t.topic), ["付款与验收", "上市"], "a topic without points goes; one left out whole keeps its own place")
  const shown = topicBoard([reports(1, ["付款", "首笔 30%", 1000, ["首笔原为 25%", 1100], ["尾款在验收后付", 1200]], ["上市", "计划明年申报", 1500]), reports(2, ["付款条件", "验收以书面为准", 2000])], { stages: [1, 2], ...accepted })
  assert.deepEqual(texts(shown), [
    ["付款与验收", "首笔 30%，尾款在书面验收后付", "首笔原为 25%", "尾款在验收后付", "验收以书面为准"],
    ["上市", "计划明年申报"],
  ])
  assert.deepEqual(accepted.topics.flatMap((t) => [...t.points, ...(t.ref ? [t.ref] : [])]).sort(), all, "stored are all of them, also the one the new conclusion repeats")
  assert.equal(acceptArrangement([{ topic: "x", text: "y", points: ["7.7"] }], board(), missing), undefined)
})

test("a conclusion with a figure its points do not have is not taken", () => {
  const { topics } = acceptArrangement([{ topic: "付款", text: "首笔 35%", points: ["1.0", "1.0.0", "1.0.1", "2.0"] }, { topic: "上市", text: "明年一定上市", points: ["1.1"] }], board(), missing)!
  assert.equal(topics[0].text, "验收以书面为准", "the latest conclusion the stages gave stands")
  assert.equal(topics[1].text, "计划明年申报", "a single point speaks for itself")
})

const live = (status: "recording" | "ended", arrangement?: TopicArrangement) => {
  const meta = { ...meetingMeta(), status, overview: undefined, arrangement, summaries: [reports(1, ["预算", "收入 3 亿", 3200], ["渠道", "渠道待定", 9100]), reports(2, ["渠道", "渠道进展顺利", 20000, ["三家已签约", 20000]])] }
  return fakeSession({ meta })
}

/** The note's summary without links and ids. */
const shown = (s: ReturnType<typeof live>) => s.session.noteSummary().markdown.replace(/ \[\[[^\]]*\]\]| \d\d:\d\d(?= \^|$)| \^m-[\w-]+$/gm, "").split("\n").filter(Boolean).slice(1, -1)

test("while the meeting runs the topics just talked about lead with their new points; the older points follow by topic", () => {
  assert.deepEqual(shown(live("recording")), ["#### 刚更新 · 00:00–00:30", "- **渠道**：渠道进展顺利", "    - 三家已签约", "> [!meeting-more]- 渠道 · 其余 1 条", "> - 渠道待定", "^m-20261027-abc123-t9100", "#### 其他主题", "- **预算**：收入 3 亿"])
  const quiet = live("recording")
  quiet.session.meta.summaries.push(reports(3))
  assert.deepEqual(shown(quiet), ["> [!meeting-more]- **渠道**：渠道进展顺利", "> - 渠道待定", "> - 三家已签约", "^m-20261027-abc123-t9100", "- **预算**：收入 3 亿"], "nothing new: every point is in its place")
})

test("afterwards a topic without a brief keeps its name and its latest points open; single statements stand beside the sections", () => {
  const topics = [
    { topic: "收入", text: "收入 3 亿", unverified: [], ref: "1.0", points: [] },
    { topic: "渠道", text: "渠道已通", unverified: [], points: ["1.1", "2.0.0"] },
    { topic: "签约", text: "渠道进展顺利", unverified: [], ref: "2.0", points: [] },
  ]
  assert.deepEqual(shown(live("ended", { stages: [1, 2], topics })), ["- **收入**：收入 3 亿", "### 渠道", "**渠道已通。**", "- 渠道待定", "- 三家已签约", "#### 其他事项", "- **签约**：渠道进展顺利"])
  assert.deepEqual(shown(live("ended", { stages: [1, 2], topics: [topics[0], topics[2]] })), ["- **收入**：收入 3 亿", "- **签约**：渠道进展顺利"], "nothing but single statements: a plain list")
  assert.deepEqual(shown(live("recording", { stages: [1], topics: topics.slice(0, 1) })).slice(0, 5), ["#### 刚更新 · 00:00–00:30", "- **渠道**：渠道进展顺利", "    - 三家已签约", "#### 其他主题", "- **收入**：收入 3 亿"], "resumed: what is new since then moves up")
  const stages = [reports(1, ["付款", "分三期付清", 7000, ...Array.from({ length: 6 }, (_, i): [string, number] => [`要点${i + 1}`, 1000 * (i + 1)])])]
  assert.deepEqual(shown(fakeSession({ meta: { ...meetingMeta(), overview: undefined, status: "ended", summaries: stages } })), ["### 付款", "**分三期付清。**", "- 要点4", "- 要点5", "- 要点6", "> [!meeting-more]- 其余 3 条", "> - 要点1", "> - 要点2", "> - 要点3", "^m-20261027-abc123-t1000"])
})

const compared = () => {
  const stages = [reports(1, ["付款", "首笔 30%", 7000, ["甲方案首笔 25%", 1000], ["乙方案首笔 30%", 2000], ["丙方案没有首笔", 3000]])]
  const proposed = {
    topic: "付款",
    text: "首笔付款定为 30%",
    brief: "乙方案的 30% 最高，所以选它，而不是 45%。",
    table: { columns: ["方案", "首笔", "备注"], rows: [["甲\\\\|A", "25%", ""], ["乙", "30%"], ["丙", ""], ["丁", "60%", ""], ["", "9%", ""]] },
    points: ["1.0", "1.0.0", "1.0.1", "1.0.2"],
  }
  return { stages, proposed, accepted: acceptArrangement([proposed], topicBoard(stages), missing)! }
}

test("afterwards a topic is its conclusion, a few sentences, a table where things are compared, and every point folded", () => {
  const { stages, accepted } = compared()
  const { session } = fakeSession({ meta: { ...meetingMeta(), overview: undefined, status: "ended", summaries: stages, arrangement: { stages: [1], ...accepted } } })
  assert.deepEqual(shown({ session } as ReturnType<typeof live>), [
    "### 付款",
    "**首笔付款定为 30%。** 乙方案的 30% 最高，所以选它，而不是 ==45%==。",
    "| 方案 | 首笔 |",
    "| --- | --- |",
    "| 甲\\|A | 25% |",
    "| 乙 | 30% |",
    "| 丁 | ==60%== |",
    "> [!meeting-more]- 全部 4 条要点",
    "> - 甲方案首笔 25%",
    "> - 乙方案首笔 30%",
    "> - 丙方案没有首笔",
    "> - 首笔 30%",
    "^m-20261027-abc123-t1000",
  ], "figures the points do not have are marked; an empty column and rows that say nothing are gone")
  const { markdown, anchors } = session.noteSummary()
  assert.match(markdown, /。\n\n\| 方案[^]*\|\n\n> \[!meeting-more\]/, "a table needs a blank line on either side")
  assert.deepEqual([1000, 2000, 7000].map((t) => anchors.get(t)?.split("-").at(-1)), ["t1000", "t1000", "t1000"])
})

test("the bold lead replaces only an exact opening sentence, not a qualification or a decimal", () => {
  const { stages, accepted } = compared()
  const { session } = fakeSession({ meta: { ...meetingMeta(), overview: undefined, status: "ended", summaries: stages, arrangement: { stages: [1], ...accepted } } })
  const topic = accepted.topics[0]
  const lead = (text: string, brief: string) => {
    topic.text = text
    topic.brief = { text: brief, unverified: [] }
    return shown({ session } as ReturnType<typeof live>)[1]
  }
  assert.equal(lead("下周交付", "下周交付。先验收。"), "**下周交付。** 先验收。")
  assert.equal(lead("下周交付", "下周交付仍需批准。"), "**下周交付。** 下周交付仍需批准。")
  assert.equal(lead("Pay 3.", "Pay 3.5 instead."), "**Pay 3.** Pay 3.5 instead.")
  assert.equal(lead("待定？", "待定？"), "**待定？**")
  assert.equal(lead("结论是“暂缓。”", "等通知。"), "**结论是“暂缓。”** 等通知。")
  assert.equal(lead("They asked “Why?”", "No reply."), "**They asked “Why?”** No reply.")
  for (const text of ["**Approved**", "**Approved**."]) assert.equal(lead(text, "Pay now."), "**Approved.** Pay now.")
  assert.equal(lead("结论是“暂缓。”", "结论是“暂缓。”先验收。"), "**结论是“暂缓。”** 先验收。")
})

test("a figure in the brief that another topic's points have is not marked, unless it is in doubt there", () => {
  const { proposed } = compared()
  const other = reports(2, ["交付", "2028 年交付", 9000, ["共 77 台", 9100]])
  other.content!.paragraphs[0].points![0].unverified = ["77"]
  const stages = [...compared().stages, other]
  const accepted = acceptArrangement([{ ...proposed, brief: "2028 年交付 77 台，共 88 万元。" }, { topic: "交付", text: "2028 年交付", points: ["2.0", "2.0.0"] }], topicBoard(stages), missing)!
  assert.deepEqual(accepted.topics[0].brief?.unverified, ["77", "88"])
})

test("a conclusion that is not taken leaves no brief behind, so the topic keeps its name above what a stage said", () => {
  const { stages, proposed } = compared()
  const accepted = acceptArrangement([{ ...proposed, text: "3 家里选乙，首笔 45%" }], topicBoard(stages), missing)!
  assert.deepEqual([accepted.topics[0].text, accepted.topics[0].brief, accepted.topics[0].table], ["首笔 30%", undefined, undefined])
  const { session } = fakeSession({ meta: { ...meetingMeta(), overview: undefined, status: "ended", summaries: stages, arrangement: { stages: [1], ...accepted } } })
  assert.deepEqual(shown({ session } as ReturnType<typeof live>).slice(0, 2), ["### 付款", "**首笔 30%。**"])
  assert.equal(acceptArrangement([{ ...proposed, brief: "" }], topicBoard(stages), missing)!.topics[0].table, undefined, "a table stands under a brief only")
})

test("a table that compares too little, or is mostly empty, is left out", () => {
  const { stages, proposed } = compared()
  const table = (columns: string[], rows: string[][]) => acceptArrangement([{ ...proposed, table: { columns, rows } }], topicBoard(stages), missing)!.topics[0].table
  assert.ok(table(["方案", "首笔"], [["甲", "25%"], ["乙", "30%"]]))
  assert.equal(table(["方案", "首笔"], [["甲", "25%"], ["乙", ""]]), undefined)
  assert.equal(table(["方案"], [["甲"], ["乙"]]), undefined)
  assert.equal(table(["方案", "a", "b", "c"], [["甲", "1", "", ""], ["乙", "", "1", ""], ["丙", "", "", "1"]]), undefined)
  assert.equal(table([], []), undefined)
})

test("what was written about a topic goes when a later stage moves it", () => {
  const { stages, accepted } = compared()
  const board = topicBoard([...stages, reports(2, ["付款", "首笔改为 40%", 9000])], { stages: [1], ...accepted })
  assert.deepEqual([board[0].conclusion.text, board[0].brief, board[0].table], ["首笔改为 40%", undefined, undefined])
  assert.ok(topicBoard([...stages, reports(2, ["交付", "分两批", 9000])], { stages: [1], ...accepted })[0].brief)
})

test("speakers are named in the brief and the table", () => {
  const { stages, proposed } = compared()
  const accepted = acceptArrangement([{ ...proposed, brief: "说话人 1 选乙。", table: { columns: ["谁", "首笔"], rows: [["说话人 1", "30%"], ["说话人 2", "25%"]] } }], topicBoard(stages), missing)!
  const { session } = fakeSession({ meta: { ...meetingMeta(), overview: undefined, status: "ended", summaries: stages, speakers: [{ id: "1", from: 0, name: "林总" }], arrangement: { stages: [1], ...accepted } } })
  session.utterances.push({ startMs: 0, endMs: 900, text: "选乙", speaker: "1" })
  const { markdown } = session.noteSummary()
  assert.match(markdown, /^\*\*首笔付款定为 30%。\*\* 林总\s?选乙。$/m)
  assert.match(markdown, /^\| 林总 \| 30% \|$/m)
})

test("of the topics just updated only the latest new points stand open", () => {
  const stages = [reports(1, ["付款", "分三期", 100, ...Array.from({ length: 7 }, (_, i): [string, number] => [`要点${i + 1}`, 1000 * (i + 1)])])]
  const lines = fakeSession({ meta: { ...meetingMeta(), overview: undefined, status: "recording", summaries: stages } }).session.noteSummary().markdown.split("\n")
  assert.deepEqual(lines.filter((l) => l.startsWith("    - ")).map((l) => l.slice(6, 9)), ["要点3", "要点4", "要点5", "要点6", "要点7"])
  assert.ok(lines.includes("> [!meeting-more]- 付款 · 其余 2 条"))
})

test("joining topics keeps what was written about those it leaves alone, and what a stage just said stays open", () => {
  const stages = [reports(1, ["付款", "分三期", 1000, ["首笔三成", 1100]], ["交付", "分两批", 2000], ["签约", "待定", 3000]), reports(2, ["签约", "周五签约", 9000])]
  const board = topicBoard(stages, { stages: [1, 2], topics: [{ topic: "付款", text: "分三期", unverified: [], ref: "1.0", points: ["1.0.0"], brief: { text: "先付三成。", unverified: [] } }, { topic: "交付", text: "分两批", unverified: [], ref: "1.1", points: [] }, { topic: "签约", text: "周五签约", unverified: [], ref: "2.0", points: ["1.2"] }] })
  const joined = joinTopics([{ topic: "交付与签约", text: "概述", from: [1, 2] }], board, missing)!
  assert.deepEqual(joined.topics.map((t) => [t.topic, t.brief?.text]), [["付款", "先付三成。"], ["交付与签约", undefined]])
  const meta = { ...meetingMeta(), overview: undefined, status: "recording" as const, summaries: stages, arrangement: { stages: [1, 2], interim: true, ...joined } }
  assert.match(fakeSession({ meta }).session.noteSummary().markdown, /^- \*\*交付与签约\*\*：概述\n {4}- 周五签约 /m)
})

test("every transcript line links to a block in the note: the point citing it, else the one before it", () => {
  const { session } = live("ended")
  session.meta.summaries[0].utterances = [3000, 3200, 5000, 9100]
  const { markdown, anchors } = session.noteSummary()
  const ids = [...markdown.matchAll(/ \^(m-[\w-]+)$/gm)].map((m) => m[1])
  assert.equal(new Set(ids).size, ids.length)
  for (const id of anchors.values()) assert.ok(ids.includes(id), id)
  assert.deepEqual([3000, 3200, 5000, 9100].map((t) => anchors.get(t)?.split("-").at(-1)), ["t3200", "t3200", "t3200", "t9100"])
})

test("a meeting begun before 1.2 and resumed keeps its old summary below the new topics", () => {
  const meta = meetingMeta()
  meta.status = "recording"
  meta.summaries.push(reports(5, ["渠道", "渠道已签约", 20000]))
  const { markdown, anchors } = fakeSession({ meta }).session.noteSummary()
  assert.ok(markdown.indexOf("#### 刚更新") < markdown.indexOf("#### 待办"))
  assert.match(markdown, /- \[ \] 补数据/)
  const ids = [...markdown.matchAll(/(?:^| )\^(m-[\w-]+)$/gm)].map((m) => m[1])
  assert.equal(new Set(ids).size, ids.length)
  for (const id of anchors.values()) assert.ok(ids.includes(id), id)
})

test("stages with nothing of substance say so once", () => {
  const meta = { ...meetingMeta(), overview: undefined, summaries: [reports(1), reports(2)] }
  assert.match(fakeSession({ meta }).session.noteSummary().markdown, /^到目前为止没有可提炼的实质内容。$/m)
})

test("a point noted again by a later stage is listed once; one that says more or something else stays", () => {
  const [entry] = topicBoard([
    reports(1, ["付款", "分三期", 1000, ["首笔不低于 30%", 1000], ["对方同意先解冻", 1100]]),
    reports(2, ["付款", "分三期付清", 2000, ["首笔不低于 30%", 2000], ["首笔不低于 35%", 2100], ["对方不同意先解冻", 2200]]),
  ])
  assert.deepEqual(shownPoints(entry).map((x) => [x.point.text, x.point.t]), [["分三期", 1000], ["首笔不低于 30%", 1000], ["对方同意先解冻", 1100], ["首笔不低于 35%", 2100], ["对方不同意先解冻", 2200]])
})

test("arranging again after a resumed recording keeps what the first arrangement merged", () => {
  const first = [reports(1, ["付款", "首笔 30%", 1000]), reports(2, ["验收", "验收以书面为准", 2000])]
  const once = acceptArrangement([{ topic: "付款", text: "首笔 30%，验收以书面为准", points: ["1.0", "2.0"] }], topicBoard(first), missing)!
  const stages = [...first, reports(3, ["上市", "明年申报", 3000])]
  const again = topicBoard(stages, { stages: [1, 2], ...once })
  assert.deepEqual(texts(again), [["付款", "首笔 30%，验收以书面为准"], ["上市", "明年申报"]])
  assert.equal(again[0].conclusion.t, 2000, "with its points in the conclusion, that has a time to link to")
  const twice = acceptArrangement(again.map((b) => ({ topic: b.topic, text: b.conclusion.text, points: topicPieces(b).map((x) => x.ref) })), again, missing)!
  assert.deepEqual(texts(topicBoard(stages, { stages: [1, 2, 3], ...twice })), texts(again))
})

test("a conclusion that turns the points around leaves them standing", () => {
  const stages = [reports(1, ["付款", "首笔款项支付给供应商", 1000]), reports(2, ["验收", "验收报告由双方签字", 2000])]
  const wrong = acceptArrangement([{ topic: "付款", text: "首笔款项不再支付给供应商，验收报告由双方签字后作废", points: ["1.0", "2.0"] }], topicBoard(stages), missing)!
  assert.deepEqual(texts(topicBoard(stages, { stages: [1, 2], ...wrong }))[0].slice(2), ["首笔款项支付给供应商", "验收报告由双方签字"])
})

test("a topic arranged as a single statement keeps it as a point once a later stage replaces it", () => {
  const stages = [reports(1, ["上市", "明年申报", 1000]), reports(2, ["上市", "推迟到后年申报", 2000])]
  assert.deepEqual(texts(topicBoard(stages, { stages: [1], topics: [{ topic: "上市", text: "明年申报", t: 1000, unverified: [], ref: "1.0", points: [] }] })), [["上市", "推迟到后年申报", "明年申报"]])
})

test("a stage stored with a figure flagged that its own lines have in words shows it plain", () => {
  const stored = (utterances: number[]) => {
    const meta = meetingMeta()
    meta.overview = undefined
    meta.summaries = [stage(1, { utterances, content: { title: "", paragraphs: [{ topic: "", text: "团队 120 人", t: 3200, unverified: ["120"] }], todos: [], open: [] } })]
    return fakeSession({ meta, transcript: "[00:00:03] 团队一百二十人 ^t3200-5600\n\n[00:00:09] 讨论预算 ^t9100-9900\n\n" }).session.noteSummary().markdown
  }
  assert.match(stored([3200]), /团队 120 人/)
  assert.match(stored([9100]), /团队 ==120== 人/, "said elsewhere in the meeting is not said in this stage")
})
