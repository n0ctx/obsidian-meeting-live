import assert from "node:assert/strict"
import { test } from "node:test"
import type { ChatMessage, CompleteOptions } from "../src/llm/client.ts"
import { applyEdit, type TextEdit } from "../src/meeting/noteSummary.ts"
import { MeetingSession, type SessionEnv } from "../src/meeting/session.ts"
import type { MeetingMeta, SummaryRecord } from "../src/meeting/types.ts"
import { utteranceLine } from "../src/meeting/transcriptFormat.ts"
import { DEFAULT_SETTINGS } from "../src/settings.ts"

const transcript = [{ startMs: 1000, endMs: 4000, text: "今年收入预计 3.2 亿元。" }, { startMs: 302_000, endMs: 305_000, text: "毛利率百分之四十二。" }].map((u) => utteranceLine(u)).join("")

function stage(index: number, startMs: number, utterance: number): SummaryRecord {
  return { index, startMs, endMs: startMs + 300_000, trigger: "auto", status: "pending", attempts: 0, utterances: [utterance] }
}

function setup(reply: (messages: ChatMessage[]) => string) {
  const prompts: ChatMessage[][] = []
  const options: (CompleteOptions | undefined)[] = []
  const files: Record<string, string> = { "m/原始转写.md": transcript, "访谈.md": "# 访谈\n\n```meeting-live\nid: m-1\n```\n\n我的速记\n" }
  const env = {
    store: {
      path: (folder: string, name: string) => `${folder}/${name}`,
      metaStamp: async () => undefined,
      saveMeta: async () => undefined,
      readTranscript: async (path: string) => files[path] ?? "",
      write: async (path: string, content: string) => void (files[path] = content),
      editNote: async (path: string, edit: (content: string) => TextEdit | undefined) => {
        const change = edit(files[path] ?? "")
        if (change) files[path] = applyEdit(files[path] ?? "", change)
      },
    },
    // The stages are not tidied here: these tests are about summaries and the overview (see llmCorrection.test.ts).
    settings: () => ({ ...DEFAULT_SETTINGS, transcriptCleanup: "off" }),
    llmConsented: () => true,
    llm: () => ({
      problem: undefined,
      model: "fake",
      target: "fake",
      inputLimit: 1_000_000,
      complete: async (messages: ChatMessage[], asked?: CompleteOptions) => {
        prompts.push(messages)
        options.push(asked)
        return reply(messages)
      },
    }),
  } as unknown as SessionEnv
  const meta = { id: "m-1", title: "访谈", notePath: "访谈.md", createdAt: "2026-10-27T14:30:00+08:00", summaries: [stage(1, 0, 1000), stage(2, 300_000, 302000)], gaps: [], segments: [], lastCutoffMs: 600_000 } as unknown as MeetingMeta
  const session = new MeetingSession(env, "m", meta, transcript)
  return { session, prompts, options, files }
}

const isArrange = (messages: ChatMessage[]) => messages[0].content.startsWith("A meeting is over")
const settle = () => new Promise((r) => setTimeout(r, 0))
const stageReply = (messages: ChatMessage[]) =>
  messages[1].content.includes("(00:00:00–")
    ? '{"title":"收入","topics":[{"topic":"收入","text":"今年收入 3.2 亿元","t":"00:00:01","points":[]},{"topic":"人员","text":"团队 30 人","t":"00:00:01","points":[]}]}'
    : '{"title":"毛利","topics":[{"topic":"收入","text":"收入 3.2 亿元，毛利率 42%","t":"00:05:02","points":[{"text":"毛利率 42%","t":"00:05:02"}]}]}'

test("each stage moves its topics on one board, which the next stage sees; the meeting's end arranges it, once", async () => {
  const { session, prompts, options, files } = setup((messages) => (isArrange(messages) ? '{"topics":[{"topic":"团队","text":"团队 30 人","points":["p3"]},{"topic":"经营","text":"收入 3.2 亿元，毛利率 42%","points":["p1","p2"]}]}' : stageReply(messages)))
  session.meta.status = "recording"
  await session.runQueue()
  await settle()
  assert.deepEqual(prompts.map(isArrange), [false, false], "one request a stage while the meeting runs")
  assert.match(prompts[1][1].content, /Board so far [^\n]*\n收入 \(0 points\): 今年收入 3\.2 亿元\n人员 \(0 points\): 团队 30 人\n/)
  assert.deepEqual(options.map((o) => o?.json), [true, true])
  assert.ok(options.every((o) => typeof o?.usage === "function"), "and their usage is counted")
  const live = files["访谈.md"]
  assert.match(live, /^```\n\n%% meeting-live-summary m-1 %%\n\nAI 阶段摘要 · 截至 10:00 · /m)
  const link = (at: string) => `[[m/原始转写#${at}]]`
  assert.ok(live.includes([
    "#### 刚更新 · 05:00–10:00",
    // Its one new point is in the conclusion word for word, which then carries the time.
    `- **收入**：收入 3.2 亿元，毛利率 42% ${link("^t302000-305000|05:02")} ^m-1-t302000`,
    "",
    "> [!meeting-more]- 收入 · 其余 1 条",
    `> - 今年收入 3.2 亿元 ${link("^t1000-4000|00:01")}`,
    "",
    "^m-1-t1000",
    "",
    "#### 其他主题",
    `- **人员**：团队 ==30== 人 ${link("^t1000-4000|00:01")}`,
  ].join("\n")), live)
  assert.match(live, /^> \[!meeting-more\]- 收入 · 其余 1 条\n> - 今年收入 3\.2 亿元 \[\[/m, "what the replaced conclusion said and the new one does not stays, below")
  assert.match(live, /%% \/meeting-live-summary m-1 %%\n\n我的速记\n$/)
  assert.match(files["m/原始转写.md"], /^\[\[访谈#\^m-1-t1000\|00:00:01\]\] 今年收入/m)
  assert.match(files["m/原始转写.md"], /^\[\[访谈#\^m-1-t302000\|00:05:02\]\] 毛利率/m)

  session.meta.status = "ended"
  await session.runQueue()
  await session.runQueue()
  await settle()
  assert.deepEqual(prompts.map(isArrange), [false, false, true])
  const note = files["访谈.md"]
  assert.ok(note.indexOf("### 团队") < note.indexOf("### 经营"), "in the order the model chose")
  assert.doesNotMatch(note, /刚更新|其他主题|### 收入|### 人员/)
  assert.deepEqual(session.meta.arrangement?.stages, [1, 2])
})

test("a failed arrangement leaves the board and says why; asking again arranges it, and a later stage folds in", async () => {
  let fail = true
  const { session, files } = setup((messages) => {
    if (!isArrange(messages)) return stageReply(messages)
    if (fail) throw new Error("网络中断")
    return '{"topics":[{"topic":"经营与团队","text":"收入 3.2 亿元","points":["p1","p2","p3"]}]}'
  })
  session.meta.status = "ended"


  await session.runQueue()
  await settle()
  assert.equal(session.meta.arrangement?.error, "网络中断")
  assert.deepEqual(session.arrangeBacklog.map((s) => s.index), [1, 2])
  assert.match(files["访谈.md"], /^### 收入\n\n\*\*/m)
  fail = false
  await session.arrangeTopics()
  await settle()
  assert.equal(session.meta.arrangement?.error, undefined)
  assert.deepEqual(session.arrangeBacklog, [])
  assert.match(files["访谈.md"], /^### 经营与团队\n\n\*\*/m)
})

test("a grouping with too many topics is asked to merge them once; what comes back is taken, and an unusable second reply leaves the first", async () => {
  const many = JSON.stringify({ topics: Array.from({ length: 13 }, (_, i) => ({ topic: `题${i}`, text: "x", points: [`p${i + 1}`] })) })
  for (const [second, headings] of [['{"topics":[{"topic":"合并","text":"收入 3.2 亿元","points":["p1","p2","p3","p4"]}]}', 1], ["抱歉", 4], ['{"topics":[{"topic":"合并","text":"x","points":[]}]}', 4]] as const) {
    let asked = 0
    const { session, prompts } = setup((messages) => (isArrange(messages) ? (asked++ ? second : many) : stageReply(messages)))
    session.meta.status = "ended"
    await session.runQueue()
    assert.equal(asked, 2)
    assert.match(prompts.at(-1)!.at(-1)!.content, /There are 13 topics; merge/)
    assert.equal(session.meta.arrangement?.topics.length, headings)
  }
})

const LETTERS = "ABCDEFGHIJKLM"
/** A meeting whose first stage brings 13 topics, one more than a reader takes in. */
function crowded(reply: (messages: ChatMessage[]) => string) {
  const topics = Array.from({ length: 13 }, (_, i) => ({ topic: `题${LETTERS[i]}`, text: `结论${LETTERS[i]}`, t: "00:00:01", points: [{ text: `要点${LETTERS[i]}`, t: "00:00:01" }] }))
  const made = setup((messages) => (messages[0].content.startsWith("A meeting is running") || isArrange(messages) ? reply(messages) : messages[1].content.includes("(00:00:00–") ? JSON.stringify({ title: "", topics }) : '{"title":"","topics":[{"topic":"前两题","text":"新结论","t":"00:05:02","points":[]}]}'))
  made.session.meta.status = "recording"
  return made
}

test("too many topics are joined while the meeting runs, and arranged properly once it is over", async () => {
  const { session, prompts, files } = crowded((messages) => (isArrange(messages) ? '{"topics":[{"topic":"全部","text":"","points":["p1"]}]}' : '{"topics":[{"topic":"前两题","text":"结论A；结论B","from":["t1","t2","t99"]},{"topic":"改名","text":"改写","from":["t3"]}]}'))
  session.meta.summaries.pop()
  await session.runQueue()
  await settle()
  assert.equal(prompts.length, 2)
  assert.match(prompts[1][1].content, /^t1\. 题A: 结论A\nt2\. 题B: 结论B$/m)
  assert.deepEqual([session.meta.arrangement?.interim, session.meta.arrangement?.topics.length, session.arrangeBacklog.length], [true, 12, 1])
  const live = files["访谈.md"]
  assert.match(live, /\*\*前两题\*\*：结论A；结论B/)
  assert.match(live, /\*\*题C\*\*：结论C/, "a topic that joined no other keeps its name and wording")
  for (const letter of LETTERS) assert.ok(live.includes(`要点${letter} `), letter)

  session.meta.summaries.push(stage(2, 300_000, 302000))
  await session.runQueue()
  assert.equal(prompts.length, 3, "twelve are few enough")
  assert.match(prompts[2][1].content, /^前两题 \(2 points\): 结论A；结论B$/m, "the next stage continues the joined topic")
  session.meta.status = "ended"
  await session.runQueue()
  assert.equal(isArrange(prompts[3]), true)
  assert.deepEqual([session.meta.arrangement?.interim, session.meta.arrangement?.stages, session.arrangeBacklog], [undefined, [1, 2], []])
})

test("a reply that joins nothing leaves the board, without an error; a meeting that ends meanwhile is still arranged", async () => {
  for (const bad of ["抱歉", '{"topics":[{"topic":"a","text":"","from":["t1"]}]}']) {
    const { session } = crowded(() => bad)
    session.meta.summaries.pop()
    await session.runQueue()
    assert.equal(session.meta.arrangement, undefined)
    assert.equal(session.arranging, false)
  }
  const { session, prompts } = crowded((messages) => {
    if (isArrange(messages)) return '{"topics":[{"topic":"全部","text":"","points":["p1"]}]}'
    session.meta.status = "ended"
    return "抱歉"
  })
  session.meta.summaries.pop()
  await session.runQueue()
  assert.deepEqual([prompts.length, session.meta.arrangement?.stages, session.meta.arrangement?.interim], [3, [1], undefined])
})

test("a join that does not answer holds up neither the next stage nor the end of the meeting", async () => {
  const { session, prompts } = crowded((messages) => (isArrange(messages) ? '{"topics":[{"topic":"全部","text":"","points":["p1"]}]}' : (new Promise(() => undefined) as unknown as string)))
  session.meta.summaries.pop()
  const queue = session.runQueue()
  while (!session.arranging) await settle()
  session.meta.summaries.push(stage(2, 300_000, 302000))
  await session.runQueue()
  while (prompts.length < 4) await settle()
  assert.equal(session.meta.summaries[1].status, "done")
  session.meta.status = "ended"
  void session.runQueue()
  await queue
  assert.deepEqual([session.meta.arrangement?.stages, session.arranging], [[1, 2], false])
})

test("a stage that comes up while the topics are arranged is summarized, and arranged after; nothing is arranged while recording", async () => {
  const { session, prompts } = setup((messages) => {
    if (!isArrange(messages)) return stageReply(messages)
    const late = session.meta.summaries[1]
    if (late.status === "failed") session.retrySummary(2)
    return '{"topics":[{"topic":"全部","text":"","points":["p1"]}]}'
  })
  session.meta.summaries[1].status = "failed"
  session.meta.status = "ended"
  await session.runQueue()
  assert.deepEqual(prompts.map(isArrange), [false, true, false, true])
  assert.deepEqual([session.meta.summaries[1].status, session.meta.arrangement?.stages], ["done", [1, 2]])

  session.meta.arrangement = undefined
  session.meta.status = "recording"
  await session.arrangeTopics()
  assert.equal(prompts.length, 4)
})

test("a stage waits for its reply no longer than ten minutes, so those behind it get their turn", async () => {
  const { session, options } = setup(stageReply)
  await session.runQueue()
  assert.ok(options.length > 0)
  for (const o of options) assert.ok(o?.limitMs && o.limitMs <= 10 * 60_000)
})
