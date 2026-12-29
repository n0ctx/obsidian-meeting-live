import assert from "node:assert/strict"
import { test } from "node:test"
import { AsrStreamer } from "../src/asr/streamer.ts"
import { AsrError, type AsrConnectionHandlers } from "../src/asr/contract.ts"
import { buildSummaryMessages, hasUnverified, parseSummary, splitFigures, unverifiedNumbers } from "../src/llm/summary.ts"
import { acceptGuesses, buildGuessMessages, parseGuesses, pickLines } from "../src/llm/speakerGuess.ts"
import { placeSummary, summaryRegion } from "../src/meeting/noteSummary.ts"
import { MeetingSession, type SessionEnv } from "../src/meeting/session.ts"
import { cleanName, nameSpeakers, namesWithin, stretchStarts, stretchesUnsure, voicesOf, withLegend, withNames } from "../src/meeting/speakerNames.ts"
import { parseTranscript, utteranceLine } from "../src/meeting/transcriptFormat.ts"
import type { MeetingMeta, SummaryContent, Utterance } from "../src/meeting/types.ts"
import { DEFAULT_SETTINGS } from "../src/settings.ts"

const say = (startMs: number, speaker: string, text: string): Utterance => ({ startMs, endMs: startMs + 900, text, speaker })
const segment = (startMs: number, durationMs = 60_000) => ({ file: `a${startMs}.ogg`, format: "ogg" as const, startMs, durationMs, startedAt: "", sampleRate: 48000, channels: 1 })
const names = (entries: Record<string, string>) => new Map(Object.entries(entries))

// ---------------------------------------------------------------- numbers of speakers are not figures

test("a speaker's number is not a figure to check, and a real figure beside it still is", () => {
  assert.deepEqual(unverifiedNumbers("说话人3提出投资2亿", "提出投资两亿"), ["2"])
  assert.deepEqual(unverifiedNumbers("Speaker 3 agreed", "agreed"), [])
  // A summary stored by an earlier version lists the label's number; it must not be highlighted, while the same number as a figure is.
  const stored = { text: "说话人3认为需要3年", unverified: ["3"] }
  assert.deepEqual(splitFigures(stored).filter((p) => p.unverified).map((p) => p.text), ["3"])
  assert.equal(splitFigures(stored).map((p) => p.text).join(""), stored.text)
  const only: SummaryContent = { title: "", paragraphs: [{ topic: "", text: "说话人 3 表示同意", unverified: ["3"] }], todos: [], open: [] }
  assert.equal(hasUnverified(only), false)
})

// ---------------------------------------------------------------- wording

test("labels in a summary read as names, in either language, and only whole labels", () => {
  const n = names({ "1": "方宁", "3": "林总" })
  assert.equal(nameSpeakers("说话人3提出，说话人 1 表示同意", n), "林总提出，方宁表示同意")
  assert.equal(nameSpeakers("说话人13和说话人 2 没说", n), "说话人13和说话人 2 没说")
  assert.equal(nameSpeakers("Speaker 3 agreed with speaker 1.", names({ "1": "Ann", "3": "Bob" })), "Bob agreed with Ann.")
  assert.equal(nameSpeakers("说话人3（林总）与林总（说话人 3）", n), "林总与林总")
  assert.equal(nameSpeakers("说话人1、3认为", n), "方宁、林总认为")
  assert.equal(nameSpeakers("说话人1、2认为", n), "说话人1、2认为", "a half-named list would read as a number standing alone")
  assert.equal(nameSpeakers("说话人3 $&", names({ "3": "$& 总" })), "$& 总 $&", "a name is text, not a replacement pattern")
})

test("a name cannot carry note syntax", () => {
  assert.equal(cleanName(" [[林总]]\n==x== ^id #tag "), "林总 x id tag")
})

// ---------------------------------------------------------------- stretches

test("a number means a person only within one connection", () => {
  const meta = { segments: [segment(0), segment(60_000)], voiceStarts: [0, 30_000, 60_000], speakers: undefined as MeetingMeta["speakers"], asrLogIds: ["a", "b", "c"] }
  const lines = [say(1000, "1", "甲"), say(31_000, "1", "乙"), say(61_000, "1", "丙")]
  assert.deepEqual(voicesOf(meta, lines).map((v) => [v.id, v.from]), [["1", 0], ["1", 30_000], ["1", 60_000]])
  meta.speakers = withNames(undefined, [{ id: "1", from: 30_000, name: "林总" }])
  assert.deepEqual(voicesOf(meta, lines).map((v) => v.name), [undefined, "林总", undefined])
  assert.deepEqual([...namesWithin(meta, lines, 30_000, 59_000)], [["1", "林总"]])
  assert.equal(namesWithin(meta, lines).size, 0, "over the whole meeting the number is ambiguous")
  meta.speakers = withNames(meta.speakers, [{ id: "1", from: 0, name: "林总" }, { id: "1", from: 60_000, name: "林总" }])
  assert.deepEqual([...namesWithin(meta, lines)], [["1", "林总"]], "the same person throughout is not ambiguous")
  assert.equal(withNames(meta.speakers, meta.speakers!.map((s) => ({ ...s, name: " " }))), undefined, "blank names take the names away")
})

test("meetings from before connections were noted split at audio segments, and say when that may not be enough", () => {
  const old = { segments: [segment(0), segment(60_000.4)], asrLogIds: ["a", "b"] }
  assert.deepEqual(stretchStarts(old), [0, 60_000])
  assert.equal(stretchesUnsure(old), false)
  assert.equal(stretchesUnsure({ ...old, asrLogIds: ["a", "b", "c"] }), true)
  // Continued by this version: what it recorded is certain, the part before is as unsure as it was.
  assert.deepEqual(stretchStarts({ ...old, segments: [...old.segments, segment(120_000)], voiceStarts: [120_000, 130_000] }), [0, 60_000, 120_000, 130_000])
  assert.equal(stretchesUnsure({ segments: [segment(0)], voiceStarts: [0, 5000], asrLogIds: ["a", "b"] }), false)
})

test("the streamer reports where each connection's sentences begin", async () => {
  const starts: number[] = []
  const finals: Utterance[] = []
  let handlers!: AsrConnectionHandlers
  const streamer = new AsrStreamer({ onFinal: (u) => finals.push(u), onInterim: () => undefined, onGap: () => undefined, onState: () => undefined, onConnected: (ms) => starts.push(ms) }, { manualTicks: true, pacing: { maxRate: 100 } })
  streamer.begin(0, async (h) => ((handlers = h), { connection: { sendAudio: () => undefined, close: () => undefined } }))
  await new Promise((r) => setImmediate(r))
  streamer.push(new Int16Array(16_000 * 4))
  streamer.tick()
  handlers.onResult({ utterances: [{ text: "一", startMs: 0, endMs: 2000, final: true, speaker: "1" }, { text: "二", startMs: 2500, endMs: 3000, final: false }] }, false)
  handlers.onClose(new AsrError("断开", false))
  streamer.retryNow()
  await new Promise((r) => setImmediate(r))
  handlers.onResult({ utterances: [{ text: "二", startMs: 0, endMs: 500, final: true, speaker: "1" }] }, false)
  assert.deepEqual(starts, [0, 2500])
  assert.deepEqual(finals.map((u) => u.startMs), [0, 2500], "the first sentence of the new connection starts at its mark")
  streamer.dispose()
})

// ---------------------------------------------------------------- the note and the transcript file

test("a ticked to-do stays ticked when its speaker is named and renamed, and no other one is ticked", () => {
  const note = (body: string) => `\`\`\`meeting-live\nid: m-1\n\`\`\`\n\n${summaryRegion("m-1", body)}\n`
  const place = (before: string, body: string, people: string[]) => {
    const edit = placeSummary(before, "m-1", body, people)!
    return before.slice(0, edit.from) + edit.text + before.slice(edit.to)
  }
  const first = note("- [x] 说话人==3==发报表 [[t#^t1-2|00:01]]\n- [ ] 说话人1约时间")
  const named = place(first, "- [ ] 林总发报表 [[t#^t1-2|00:01]]\n- [ ] 说话人1约时间", ["林总"])
  assert.match(named, /- \[x\] 林总发报表/)
  assert.match(named, /- \[ \] 说话人1约时间/)
  assert.match(place(named, "- [ ] 周总发报表 [[t#^t1-2|00:01]]\n- [ ] 说话人1约时间", ["周总", "林总"]), /- \[x\] 周总发报表/)
  // Two that differ only in who does them: which one was ticked cannot be told, so neither is.
  assert.doesNotMatch(place(first, "- [ ] 林总发报表\n- [ ] 周总发报表", ["林总", "周总"]), /\[x\]/)
})

test("the transcript file says who is who in one line that comes and goes, and its sentences stay as they were", () => {
  const body = "---\nmeeting: m-1\n---\n\n> [!info] 转写\n\n![[a.ogg]]\n\n" + utteranceLine(say(1000, "3", "你好")) + utteranceLine(say(61_000, "3", "再见"))
  const once = withLegend(body, [{ id: "3", from: 0, name: "林总" }], "zh")
  assert.match(once, /转写\n\n> \[!info\] 说话人：S3 林总\n\n!\[\[a\.ogg/)
  assert.deepEqual(parseTranscript(once), parseTranscript(body))
  const twice = withLegend(once, [{ id: "3", from: 0, name: "周总" }, { id: "3", from: 60_000, name: "Bob" }], "en")
  assert.match(twice, /> \[!info\] Speakers: S3 周总, S3 \(from 00:01:00\) Bob\n/)
  assert.doesNotMatch(twice, /林总/)
  assert.equal(withLegend(twice, undefined, "zh"), body)
})

// ---------------------------------------------------------------- proposals

const TALK = [say(1000, "1", "林总您好，请您介绍一下情况"), say(3000, "2", "好的，我先说收入"), say(5000, "3", "大家好我是何青"), say(7000, "2", "今年两个亿")]
const voices = () => voicesOf({ segments: [segment(0)] }, TALK)

test("a proposed name needs a voice that was asked about, and a name said to it or by it", () => {
  const accept = (label: string, name: string, t: string, known: string[] = []) => acceptGuesses([{ label, name, t }], TALK, voices(), known).map((g) => [g.id, g.name, g.t])
  assert.deepEqual(accept("说话人 2", "林总", "00:00:01"), [["2", "林总", 1000]])
  assert.deepEqual(accept("Speaker 3", "何青", "[00:00:05]"), [["3", "何青", 5000]])
  assert.deepEqual(accept("说话人 1", "林总", "00:00:01"), [], "who says a name is not the one it names")
  assert.deepEqual(accept("说话人 2", "李总", "00:00:03"), [], "a name nobody said")
  assert.deepEqual(accept("说话人 2", "李总", "00:00:03", ["李总"]), [], "a known name nobody said")
  assert.deepEqual(accept("说话人 9", "林总", "00:00:01"), [])
  assert.deepEqual(accept("说话人 2", "林总", "00:09:00"), [["2", "林总", 1000]], "a wrong citation gives way to the line that does show it")
  assert.deepEqual(accept("说话人 2", "说话人 1", "00:00:01"), [])
})

test("a proposal says no more than was said, and not of a voice that uses the name for someone else", () => {
  const accept = (lines: Utterance[], id: string, name: string, known: string[] = []) => acceptGuesses([{ label: id, name, t: "00:00:01" }], lines, voicesOf({ segments: [segment(0)] }, lines), known).map((g) => g.name)
  assert.deepEqual(accept(TALK, "2", "林晓舟", ["林晓舟"]), ["林总"], "which 林 it is was not said")
  assert.deepEqual(accept([say(1000, "1", "晓舟你讲讲"), say(2000, "2", "好")], "2", "林晓舟", ["林晓舟"]), ["林晓舟"])
  assert.deepEqual(accept([...TALK, say(9000, "2", "林总刚才说得对")], "2", "林总"), [], "it talks of 林总 itself")
  assert.deepEqual(accept([...TALK, say(9000, "2", "我是林总")], "2", "林总"), ["林总"])
  assert.deepEqual(accept([say(1000, "1", "我是跟林总说过的")], "1", "林总"), [])
  assert.deepEqual(accept([say(1000, "1", "我是林总的助理")], "1", "林总"), [])
  const far = [say(1000, "1", "林总您好"), ...[2, 3, 4].map((n) => say(n * 1000, "3", "嗯")), say(9000, "2", "好")]
  assert.deepEqual(accept(far, "2", "林总"), [], "said nowhere near the voice")
})

test("a reply that is not the asked-for JSON is told from one that names nobody", () => {
  assert.equal(parseGuesses("我不确定"), undefined)
  assert.equal(parseGuesses('{"people":[]}'), undefined)
  assert.deepEqual(parseGuesses('```json\n{"speakers":[]}\n```'), [])
  assert.deepEqual(parseGuesses('{"speakers":[{"label":3,"name":"林总","t":"00:00:01"},{"label":"1"},null]}'), [{ label: "3", name: "林总", t: "00:00:01" }])
})

test("a long meeting sends the lines that show who is who, within the budget", () => {
  const long = Array.from({ length: 3000 }, (_, i) => say(i * 1000, i === 2500 ? "7" : "1", i === 2499 ? "有请李老师讲一下" : "这里是一段没有名字的普通发言内容"))
  const picked = pickLines(long, [{ id: "7" }], [], 3000, "zh")
  assert.ok(picked.length < 200)
  assert.ok(picked.some((u) => u.text.includes("李老师")) && picked.some((u) => u.speaker === "7"))
  assert.deepEqual(picked, [...picked].sort((a, b) => a.startMs - b.startMs))
  assert.equal(pickLines(TALK, voices(), [], 3000, "zh"), TALK, "a short one goes whole")
})

test("the summary request says who is identified and asks for labels all the same; the guess request lists what to find", () => {
  const request = buildSummaryMessages("会", "", { startMs: 0, endMs: 9000 }, TALK, [], undefined, "zh", names({ "2": "林总" }))[1].content
  assert.match(request, /说话人 2 = 林总/)
  assert.match(request, /说话人 2：好的/)
  assert.doesNotMatch(buildSummaryMessages("会", "", { startMs: 0, endMs: 9000 }, TALK, [], undefined, "zh")[1].content, /identified so far/)
  const [asked, named] = [voices().filter((v) => v.id === "2"), voices().filter((v) => v.id === "3").map((v) => ({ ...v, name: "何青" }))]
  const guess = buildGuessMessages("会", TALK, asked, named, ["远景"], "zh")[1].content
  assert.match(guess, /Known names: 远景/)
  assert.match(guess, /Already identified: 说话人 3 = 何青/)
  assert.match(guess, /Labels to identify: 说话人 2 \(2 lines\)\n/)
})

// ---------------------------------------------------------------- a whole meeting

function meeting(reply: (kind: string) => string | Error = () => '{"speakers":[]}', override: Partial<SessionEnv> = {}, meta: Partial<MeetingMeta> = {}) {
  const files = new Map<string, string>()
  const lines = [...TALK, say(9000, "2", "报表下周给到"), say(11_000, "1", "好"), say(13_000, "1", "谢谢")]
  files.set("m/会 原始转写.md", "---\nmeeting: m-1\n---\n\n> [!info] 转写\n\n![[a.ogg]]\n\n" + lines.map((u) => utteranceLine(u, "会")).join(""))
  files.set("会.md", "我的速记\n\n### 录音\n```meeting-live\nid: m-1\n```\n")
  const requests: string[] = []
  const content = parseSummary('{"title":"说话人 2 汇报","paragraphs":[{"topic":"收入","text":"说话人2称今年收入两个亿","t":"00:00:07"}],"todos":[{"text":"说话人 2 下周给报表","t":"00:00:09"}],"open":[]}', lines)!
  const full = {
    version: 1, id: "m-1", title: "会", name: "会", notePath: "会.md", createdAt: "2026-12-29T10:00:00+08:00", updatedAt: "", status: "ended", segments: [segment(0)], gaps: [], lastCutoffMs: 60_000, asrLogIds: ["a"], minutes: [],
    summaries: [{ index: 1, startMs: 0, endMs: 60_000, trigger: "final", status: "done", attempts: 1, utterances: lines.map((u) => u.startMs), content }],
    overview: { stages: [1], content }, ...meta,
  } as MeetingMeta
  const env = {
    store: {
      path: (folder: string, name: string) => `${folder}/${name}`,
      readNote: async () => files.get("会.md")!,
      readTranscript: async (path: string) => files.get(path) ?? "",
      write: async (path: string, text: string) => void files.set(path, text),
      uniquePath: async (folder: string, name: string) => `${folder}/${name}.md`,
      saveMeta: async (folder: string, saved: MeetingMeta) => void files.set(`${folder}/meeting.json`, JSON.stringify(saved)),
      renameMeeting: async (folder: string, from: string) => ({ folder, name: from }),
      editNote: async (path: string, edit: (c: string) => { from: number; to: number; text: string } | undefined) => {
        const before = files.get(path)!
        const change = edit(before)
        if (change) files.set(path, before.slice(0, change.from) + change.text + before.slice(change.to))
      },
    },
    settings: () => ({ ...DEFAULT_SETTINGS, noteLanguage: "zh" as const }),
    asrContextConsented: () => false,
    llmConsented: () => true,
    llm: () => ({
      problem: undefined, model: "m", target: "", inputLimit: 100_000,
      complete: async (messages: { role: string; content: string }[]) => {
        requests.push(messages[1].content)
        const answer = reply(messages[0].content)
        if (answer instanceof Error) throw answer
        return answer
      },
    }),
    ...override,
  } as unknown as SessionEnv
  return { session: new MeetingSession(env, "m", full, files.get("m/会 原始转写.md")!), files, requests }
}

test("naming a speaker rewrites the note, the legend and the minutes request; taking the name back restores them", async () => {
  const { session, files, requests } = meeting(() => "纪要")
  await session.publishSummary()
  const before = files.get("会.md")!
  assert.match(before, /说话人2称今年/)
  files.set("会.md", before.replace("- [ ]", "- [x]"))

  await session.nameSpeakers([{ id: "2", from: 0, name: "林总" }])
  const note = files.get("会.md")!
  assert.match(note, /### 林总汇报 ·/)
  assert.match(note, /林总称今年收入两个亿/)
  assert.match(note, /- \[x\] 林总下周给报表/)
  assert.doesNotMatch(note, /说话人 ?2/)
  assert.ok(note.startsWith("我的速记\n"))
  const transcript = files.get("m/会 原始转写.md")!
  assert.match(transcript, /> \[!info\] 说话人：S2 林总/)
  assert.match(transcript, /\*\*S2\*\* 好的/, "the lines keep the label earlier versions and other tools read")
  const saved = JSON.parse(files.get("m/meeting.json")!) as MeetingMeta
  assert.deepEqual(saved.speakers, [{ id: "2", from: 0, name: "林总" }])
  assert.match(saved.summaries[0].content!.paragraphs[0].text, /说话人2/, "the stored summary keeps the label, so a name can change")

  await session.generateMinutes("写纪要", [])
  assert.match(requests.at(-1)!, /林总：好的，我先说收入/)
  assert.match(requests.at(-1)!, /说话人 1：林总您好/)

  await session.nameSpeakers([{ id: "2", from: 0, name: "" }])
  assert.equal(files.get("会.md"), before.replace("- [ ]", "- [x]"))
  assert.doesNotMatch(files.get("m/会 原始转写.md")!, /说话人：/)
})

test("proposals are kept apart from names until they are taken, survive a reload, and are gone once the voice is named", async () => {
  const { session, files, requests } = meeting(() => '{"speakers":[{"label":"说话人 2","name":"林总","t":"00:00:01"},{"label":"说话人 1","name":"林总","t":"00:00:01"}]}')
  await session.guessSpeakers()
  assert.equal(requests.length, 1)
  assert.doesNotMatch(requests[0], /Labels to identify:.*说话人 3/, "a voice with one line is not asked about")
  assert.deepEqual(session.openGuesses.map((g) => [g.id, g.name]), [["2", "林总"]])
  assert.equal(session.meta.speakers, undefined)
  assert.doesNotMatch(files.get("会.md")!, /林总/)
  assert.equal((JSON.parse(files.get("m/meeting.json")!) as MeetingMeta).speakerGuesses?.length, 1)
  await session.nameSpeakers([{ id: "2", from: 0, name: "林舟" }])
  assert.deepEqual(session.openGuesses, [])
  assert.equal(session.meta.speakerGuesses, undefined)
})

test("nothing is asked without consent, a model or an unnamed voice, and a failure leaves names and note alone", async () => {
  for (const override of [{ llmConsented: () => false }, { llm: () => ({ problem: "未配置", model: "", target: "", inputLimit: 1, complete: async () => assert.fail("asked") }) }] as unknown as Partial<SessionEnv>[]) {
    const { session, requests } = meeting(undefined, override)
    await session.guessSpeakers()
    assert.equal(requests.length, 0)
  }
  const all = ["1", "2", "3"].map((id) => ({ id, from: 0, name: `人${id}` }))
  const named = meeting(undefined, {}, { speakers: all })
  await named.session.guessSpeakers()
  assert.equal(named.requests.length, 0)

  const failing = meeting(() => new Error("网络中断"))
  const note = failing.files.get("会.md")
  await assert.rejects(failing.session.guessSpeakers(), /网络中断/)
  assert.deepEqual(failing.session.guessing, { status: "error", message: "网络中断" })
  assert.equal(failing.files.get("会.md"), note)
  const unreadable = meeting(() => "不知道")
  await assert.rejects(unreadable.session.guessSpeakers())
})
