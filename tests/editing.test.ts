import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { asrContextFor, type AsrContext } from "../src/asr/context.ts"
import type { AsrConnect, AsrUtterance } from "../src/asr/contract.ts"
import { learnCorrections } from "../src/asr/learn.ts"
import { resolveLive, type ResolvedLive } from "../src/asr/providers/registry.ts"
import { AsrStreamer } from "../src/asr/streamer.ts"
import { AudioCapture } from "../src/audio/capture.ts"
import { SegmentRecorder } from "../src/audio/recorder.ts"
import { MeetingSession, type SessionEnv } from "../src/meeting/session.ts"
import { parseTranscript } from "../src/meeting/transcriptFormat.ts"
import type { MeetingMeta, Utterance } from "../src/meeting/types.ts"
import { DEFAULT_SETTINGS } from "../src/settings.ts"

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r))
}
const learned = (before: string, after: string) => learnCorrections(before, after).map((p) => `${p.from}→${p.to}`)

test("an edit teaches the whole misheard word, not only the characters that changed", () => {
  assert.deepEqual(learned("兰箭的进展怎么样", "蓝箭的进展怎么样"), ["兰箭→蓝箭"])
  assert.deepEqual(learned("孟新兰说产能紧", "孟星澜说产能紧"), ["孟新兰→孟星澜"])
  assert.deepEqual(learned("张伟名来了", "章伟明来了"), ["张伟名→章伟明"], "two changes in one name are one word")
  assert.deepEqual(learned("兰箭和甲木都在", "蓝箭和甲沐都在"), ["兰箭→蓝箭", "甲木→甲沐"])
  assert.deepEqual(learned("申报科创板，但还要看", "申报青柠科技，但还要看"), ["科创板→青柠科技"], "a character both words happen to share")
  assert.deepEqual(learned("用 deep seek 跑一下", "用DeepSeek跑一下"), ["deep seek→DeepSeek"])
  assert.deepEqual(learned("we met lime tech today", "we met LimeTech today"), ["lime tech→LimeTech"])
})

test("an edit that says nothing about the rest of the meeting teaches nothing", () => {
  assert.deepEqual(learned("收入三亿", "收入四亿"), [], "a number")
  assert.deepEqual(learned("收入3亿元", "收入5亿元"), [], "a number")
  assert.deepEqual(learned("他来了", "她来了"), [], "a pronoun")
  assert.deepEqual(learned("可以投", "不可以投"), [], "a word added")
  assert.deepEqual(learned("嗯那个我们", "我们"), [], "filler removed")
  assert.deepEqual(learned("你好世界", "你好，世界。"), [], "punctuation")
  assert.deepEqual(learned("这句话完全不一样", "公司打算明年上市融资"), [], "a sentence written anew")
  assert.deepEqual(learned("", "补一句"), [])
})

interface Connection {
  words: string[]
  sent: number
  closed: boolean
  emit: (utterances: AsrUtterance[]) => void
}

/** A live session whose recognizer records the hotwords each connection was opened with. */
function liveSession(t: TestContext, options: { speakers?: boolean; hotwords?: boolean; inPlace?: boolean } = {}) {
  t.mock.method(AudioCapture, "open", async () => ({ sampleRate: 16000, channels: 1, deviceLabel: "麦克风", close: async () => undefined }))
  t.mock.method(SegmentRecorder, "create", async () => ({ write: () => undefined, close: async () => undefined }))
  const files: Record<string, string> = {}
  const connections: Connection[] = []
  const state = { consented: true, reply: "" }
  const connector = (words: string[]): AsrConnect => async (handlers) => {
    const record: Connection = { words, sent: 0, closed: false, emit: (utterances) => handlers.onResult({ utterances }, false) }
    connections.push(record)
    return {
      connection: {
        sendAudio: (pcm, last) => {
          record.sent += pcm.length
          if (last) handlers.onResult({ utterances: [] }, true)
        },
        close: () => void (record.closed = true),
        ...(options.inPlace ? { setHotwords: (next: string[]) => void (record.words = next) } : {}),
      },
    }
  }
  const env = {
    store: {
      path: (folder: string, name: string) => `${folder}/${name}`,
      audioFile: async () => "m/audio/1.wav",
      fullPath: (path: string) => path,
      appendTranscript: async (path: string, text: string) => void (files[path] = (files[path] ?? "") + text),
      readTranscript: async (path: string) => files[path] ?? "",
      write: async (path: string, text: string) => void (files[path] = text),
      metaStamp: async () => undefined,
      saveMeta: async () => undefined,
      editNote: async () => undefined,
      readNote: async () => "",
      onNoteModified: () => () => undefined,
    },
    settings: () => ({ ...DEFAULT_SETTINGS, hotwords: "甲乙资本", audioFormat: "wav" as const }),
    asr: (context?: () => AsrContext | undefined): ResolvedLive => ({ id: "volc", name: "火山引擎", pacing: { maxRate: 100 }, hotwords: options.hotwords ?? true, speakers: options.speakers ?? false, connect: connector(context?.()?.hotwords ?? []) }),
    asrContextConsent: async () => false,
    asrContextConsented: () => false,
    machine: () => "here",
    microphone: async () => "",
    asrConsented: () => state.consented,
    llmConsented: () => true,
    llm: () => ({ model: "m", target: "t", complete: async () => state.reply }),
    claim: () => undefined,
    release: () => undefined,
  } as unknown as SessionEnv
  const meta = { id: "m-1", title: "会议", notePath: "会议.md", createdAt: "2026-12-15T14:30:00+08:00", summaries: [], gaps: [], segments: [], minutes: [], lastCutoffMs: 0, asrLogIds: [] } as unknown as MeetingMeta
  const session = new MeetingSession(env, "m", meta, "")
  // A failed assertion must not leave the session's timers holding the process.
  t.after(() => session.shutdown())
  const streamer = () => (session as unknown as { asr: AsrStreamer }).asr
  /** Feeds a second of audio and lets the streamer send it. */
  const hear = () => {
    streamer().push(new Int16Array(16000))
    streamer().tick()
  }
  const written = () => parseTranscript(files[session.transcriptPath] ?? "").map((u) => u.text)
  return { session, connections, state, hear, written }
}

const final = (text: string, startMs: number, endMs: number): AsrUtterance => ({ text, startMs, endMs, final: true })

test("an edited sentence is rewritten in the transcript, and later sentences stay as recognized until the word is remembered", async (t) => {
  const { session, connections, written } = liveSession(t)
  await session.start()
  await settle()
  connections[0].emit([final("兰箭的进展", 0, 400)])
  assert.deepEqual(session.editUtterance(session.utterances[0], " 蓝箭的进展\n很快 "), [{ from: "兰箭", to: "蓝箭" }])
  connections[0].emit([final("兰箭说产能紧", 500, 900)])
  await settle()
  assert.deepEqual(written(), ["蓝箭的进展 很快", "兰箭说产能紧"], "a line break stays out of the transcript line")
  session.editUtterance(session.utterances[0], "  ")
  assert.equal(session.utterances[0].text, "蓝箭的进展 很快", "a sentence cannot be emptied")
  await session.stop()
})

test("a remembered word corrects what was written and what comes, reaches the recognizer, and can be undone", async (t) => {
  const { session, connections, hear, written } = liveSession(t)
  await session.start()
  await settle()
  hear()
  connections[0].emit([final("兰箭的进展", 0, 300), final("兰箭说产能紧", 400, 800)])
  const pairs = session.editUtterance(session.utterances[0], "蓝箭的进展")
  assert.deepEqual(pairs, [{ from: "兰箭", to: "蓝箭" }])
  const done = session.rememberCorrections(pairs)
  assert.deepEqual([done.changed, done.recognizer], [1, "now"])
  await settle()
  assert.deepEqual(written(), ["蓝箭的进展", "蓝箭说产能紧"])
  assert.equal(connections.length, 1, "the stream is not cut in the middle of a sentence")

  hear()
  connections[0].emit([final("兰箭明年上市", 900, 1500), { text: "还有", startMs: 1600, endMs: 1900, final: false }])
  await settle()
  assert.equal(session.utterances[2].text, "蓝箭明年上市")
  assert.equal(connections.length, 2)
  assert.equal(connections[0].closed, true)
  assert.deepEqual(connections[1].words, ["蓝箭", "甲乙资本"])
  ;(session as unknown as { asr: AsrStreamer }).asr.tick()
  ;(session as unknown as { asr: AsrStreamer }).asr.tick()
  assert.equal(connections[1].sent, 6400, "what came after the confirmed sentence is heard again, in whole chunks")
  connections[1].emit([final("还有订单", 100, 400)])
  assert.deepEqual(session.utterances.at(-1), { startMs: 1600, endMs: 1900, text: "还有订单" })

  done.undo()
  await settle()
  assert.deepEqual(written(), ["蓝箭的进展", "兰箭说产能紧", "蓝箭明年上市", "还有订单"], "the edit itself stays")
  connections[1].emit([final("兰箭", 410, 490)])
  assert.equal(session.utterances.at(-1)!.text, "兰箭")
  await session.stop()
  assert.deepEqual(session.meta.gaps, [])
})

test("a recognizer that labels speakers is not reopened; it gets the word when the meeting resumes", async (t) => {
  const { session, connections } = liveSession(t, { speakers: true })
  await session.start()
  await settle()
  assert.equal(session.rememberCorrections([{ from: "兰箭", to: "蓝箭" }]).recognizer, "next")
  connections[0].emit([final("兰箭", 0, 400)])
  await settle()
  assert.equal(connections.length, 1)
  assert.equal(session.utterances[0].text, "蓝箭")
  await session.pause()
  await session.start()
  await settle()
  assert.deepEqual(connections[1].words, ["蓝箭", "甲乙资本"])
  await session.stop()
})

test("a name given to a voice holds for its connection only: after a pause the same number is someone to be named again", async (t) => {
  const { session, connections, hear } = liveSession(t, { speakers: true })
  await session.start()
  await settle()
  hear()
  connections[0].emit([{ ...final("你好", 0, 400), speaker: "1" }])
  session.meta.segments[0].durationMs = 1000
  await session.pause()
  await session.start()
  await settle()
  hear()
  connections[1].emit([{ ...final("再见", 0, 400), speaker: "1" }])
  await session.nameSpeakers([{ id: "1", from: 0, name: "林总" }])
  assert.deepEqual(session.utterances.map((u) => session.speakerNameOf(u)), ["林总", undefined])
  await session.stop()
  assert.deepEqual(session.meta.voiceStarts, [0, 1000])

  const plain = liveSession(t)
  await plain.session.start()
  await settle()
  await plain.session.stop()
  assert.equal(plain.session.meta.voiceStarts, undefined, "nothing to keep for a recognizer that labels no one")
})

test("a stream that takes hotwords while it runs is told at once, and one that takes none is left alone", async (t) => {
  const live = liveSession(t, { inPlace: true, speakers: true })
  await live.session.start()
  await settle()
  assert.equal(live.session.rememberCorrections([{ from: "兰箭", to: "蓝箭" }]).recognizer, "now")
  assert.deepEqual(live.connections[0].words, ["蓝箭", "甲乙资本"])
  await live.session.stop()

  const deaf = liveSession(t, { hotwords: false })
  await deaf.session.start()
  await settle()
  assert.equal(deaf.session.rememberCorrections([{ from: "兰箭", to: "蓝箭" }]).recognizer, "never")
  await deaf.session.stop()
})

test("a live host chosen during the meeting and not agreed to is not connected to for a remembered word", async (t) => {
  const { session, connections, state } = liveSession(t)
  await session.start()
  await settle()
  state.consented = false
  assert.equal(session.rememberCorrections([{ from: "兰箭", to: "蓝箭" }]).recognizer, "next")
  connections[0].emit([final("好的", 0, 400)])
  await settle()
  assert.equal(connections.length, 1)
  await session.stop()
})

test("the model does not change a line the user edited, and restoring the recognized text keeps the edit", async (t) => {
  const { session, connections, state } = liveSession(t)
  await session.start()
  await settle()
  connections[0].emit([final("嗯兰箭的产能很紧张", 0, 300), final("嗯订单排到明年三月", 400, 800)])
  session.editUtterance(session.utterances[0], "嗯蓝箭的产能很紧张")
  state.reply = JSON.stringify({ lines: [{ n: 1, text: "蓝箭的产能很紧张" }, { n: 2, text: "订单排到明年三月" }] })
  const items = session.utterances
  await (session as unknown as { cleanWindow(record: object, items: Utterance[]): Promise<void> }).cleanWindow({}, items)
  assert.deepEqual(items.map((u) => u.text), ["嗯蓝箭的产能很紧张", "订单排到明年三月"])

  session.editUtterance(items[1], "订单排到明年五月")
  await session.restoreRecognized()
  assert.deepEqual(items.map((u) => u.text), ["嗯蓝箭的产能很紧张", "订单排到明年五月"])
  assert.deepEqual(session.meta.edited, { "t0-300": "嗯兰箭的产能很紧张", "t400-800": "嗯订单排到明年三月" }, "what was recognized is kept")
  await session.stop()
})

test("remembering a pair drops its reverse and an older pair for the same word", (t) => {
  const { session } = liveSession(t)
  session.rememberCorrections([{ from: "兰箭", to: "蓝剑" }, { from: "甲沐", to: "甲木" }])
  session.rememberCorrections([{ from: "兰箭", to: "蓝箭" }, { from: "甲木", to: "甲沐" }])
  assert.deepEqual(session.meta.learned, [{ from: "兰箭", to: "蓝箭" }, { from: "甲木", to: "甲沐" }])
})

test("remembered words go before the typed hotwords without the note's names being agreed to", () => {
  const note = { hotwords: ["孟星澜"], scene: ["访谈"], corrections: [] }
  assert.deepEqual(asrContextFor({ hotwords: "甲乙资本", meetingContext: "科技投资" }, note, false, ["蓝箭"]), { hotwords: ["蓝箭", "甲乙资本"] })
})

test("every service that takes hotwords says so to the session", () => {
  for (const [service, hotwords] of [["dashscope", true], ["assemblyai", true], ["volc", true], ["deepgram", false], ["sherpa", false]] as const) {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), accounts: [{ id: "a", service, name: "", options: {} }] } as unknown as typeof DEFAULT_SETTINGS
    settings.roles.live = "a"
    const live = resolveLive({ secrets: { getSecret: () => "k" } as never, settings, context: () => ({ hotwords: ["蓝箭"] }) })
    assert.equal(!!live.hotwords, hotwords, `${service}: ${live.problem ?? ""}`)
  }
})
