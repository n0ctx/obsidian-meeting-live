// One vault on several computers: synced while a meeting records, checked out with other line ends, opened on other file systems.
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { chooseMicrophone, chosenMicrophone, machineId } from "../src/machine.ts"
import { AudioCapture } from "../src/audio/capture.ts"
import { SegmentRecorder } from "../src/audio/recorder.ts"
import { MeetingManager } from "../src/meeting/manager.ts"
import { isCardHeading, summaryRegion, summaryRegions, withCardHeadings } from "../src/meeting/noteSummary.ts"
import { MeetingStore, noteName } from "../src/meeting/store.ts"
import { parseTranscript } from "../src/meeting/transcriptFormat.ts"
import type { MeetingMeta } from "../src/meeting/types.ts"
import { DEFAULT_SETTINGS } from "../src/settings.ts"
import { FileSystemAdapter } from "./support/obsidian.ts"

const dirs: string[] = []
after(() => Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true }))))

/** Obsidian's adapter over a real folder; `exists` tells case apart only when asked to, as on macOS and Windows. */
class DiskAdapter extends FileSystemAdapter {
  readonly base: string
  constructor(base: string) {
    super()
    this.base = base
  }
  getFullPath = (path: string) => join(this.base, path)
  read = (path: string) => fs.readFile(this.getFullPath(path), "utf8")
  write = (path: string, data: string) => fs.writeFile(this.getFullPath(path), data)
  append = (path: string, data: string) => fs.appendFile(this.getFullPath(path), data)
  mkdir = (path: string) => fs.mkdir(this.getFullPath(path), { recursive: true })
  async exists(path: string, sensitive = false) {
    const names = await fs.readdir(join(this.getFullPath(path), "..")).catch((): string[] => [])
    const name = path.split("/").pop()!
    return names.some((n) => n === name || (!sensitive && n.toLowerCase() === name.toLowerCase()))
  }
  async list(path: string) {
    const entries = await fs.readdir(this.getFullPath(path), { withFileTypes: true })
    return { folders: entries.filter((e) => e.isDirectory()).map((e) => `${path}/${e.name}`), files: [] }
  }
}

const meeting = (over: Partial<MeetingMeta>): MeetingMeta => ({
  version: 1, id: "m-20270101-abc123", title: "Weekly", name: "Weekly", transcriptFile: "Raw transcript.md", notePath: "Weekly.md",
  createdAt: "2027-01-01T10:00:00+09:00", updatedAt: "2027-01-01T01:05:00.000Z", status: "recording", gaps: [], summaries: [], lastCutoffMs: 0, asrLogIds: [], minutes: [],
  segments: [{ file: "Meetings/Weekly/audio/Weekly audio 01.ogg", format: "ogg", startMs: 0, durationMs: 300_000, startedAt: "2027-01-01T01:00:00.000Z", sampleRate: 48_000, channels: 1 }],
  ...over,
})

async function vault(meta: MeetingMeta, machine = "here") {
  const base = await fs.mkdtemp(join(tmpdir(), "ml-shared-"))
  dirs.push(base)
  const adapter = new DiskAdapter(base)
  const calls = { model: 0 }
  const app = { vault: { adapter, getFileByPath: () => null, on: () => ({}), offref: () => undefined }, workspace: { getLeavesOfType: () => [] }, fileManager: {} }
  const store = new MeetingStore(app as never, () => "Meetings")
  await adapter.mkdir("Meetings/Weekly/audio")
  const write = async (next: MeetingMeta, transcript = "[00:00:08] hello ^t8000-9000\n\n") => {
    await adapter.write("Meetings/Weekly/Weekly Raw transcript.md", transcript)
    await adapter.write("Meetings/Weekly/meeting.json", JSON.stringify(next, null, 2))
  }
  await write(meta)
  const env = {
    settings: () => ({ ...DEFAULT_SETTINGS }), machine: () => machine, microphone: async () => "", asr: () => ({ id: "none", name: "", connect: null }), asrContextConsented: () => true, asrConsented: () => true, llmConsented: () => true,
    llm: () => ({ problem: undefined, model: "m", target: "t", complete: async () => (calls.model++, "{}") }),
  }
  const manager = new MeetingManager(store, env as never)
  return { manager, write, calls, adapter, store, text: () => adapter.read("Meetings/Weekly/meeting.json") }
}

for (const [from, machine] of [["1.3.1", "other"], ["an earlier version, its audio not synced", undefined]] as const) {
  test(`a meeting another computer is recording (${from}) is shown and never written`, async () => {
    const v = await vault(meeting({ machine }))
    const before = await v.text()
    const session = (await v.manager.get("m-20270101-abc123"))!
    assert.deepEqual([session.elsewhere, session.isLive, session.durationMs, session.utterances.length], [true, false, 300_000, 1])
    session.setCollapsed(true)
    session.rename("Mine now")
    await session.publishSummary()
    await session.saveNow()
    await assert.rejects(session.start(), /另一台电脑/)
    await assert.rejects(session.stop(), /另一台电脑/)
    assert.equal(await v.text(), before)
  })
}

test("each sync of it is read, until the other computer has ended the meeting", async () => {
  const v = await vault(meeting({ machine: "other" }))
  const replaced: unknown[] = []
  v.manager.on("replaced", (id: unknown) => replaced.push(id))
  const first = await v.manager.get("m-20270101-abc123")
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  assert.deepEqual(replaced, [], "the same state again is no news")
  await v.write(meeting({ machine: "other", status: "ended", updatedAt: "2027-01-01T02:00:00.000Z" }), "[00:00:08] hello ^t8000-9000\n\n[00:00:10] more ^t10000-11000\n\n")
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  const second = (await v.manager.get("m-20270101-abc123"))!
  assert.notEqual(second, first)
  assert.deepEqual([replaced.length, second.elsewhere, second.status, second.utterances.length], [1, false, "ended", 2])
})

test("a meeting changed on another computer replaces the older one in memory; this computer's own saves do not", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const session = (await v.manager.get("m-20270101-abc123"))!
  session.rename("Renamed here")
  await session.saveNow()
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  assert.equal(await v.manager.get(session.id), session)
  await v.write({ ...meeting({ status: "ended" }), title: "Renamed there", updatedAt: "2099-01-01T00:00:00.000Z" })
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  assert.equal((await v.manager.get(session.id))!.meta.title, "Renamed there")
  await v.adapter.write("Meetings/Weekly/meeting.json", "<<<<<<< HEAD\n{")
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  assert.ok(await v.manager.get(session.id), "a file in conflict takes nothing away")
})

test("taken over, it is this computer's, with the recording that is not here kept in place", async () => {
  const v = await vault(meeting({ machine: "other" }))
  const session = (await v.manager.get("m-20270101-abc123"))!
  await session.takeOver()
  const mine = (await v.manager.get(session.id))!
  const saved = JSON.parse(await v.text()) as MeetingMeta
  assert.deepEqual([mine.elsewhere, saved.status, saved.machine, saved.segments.length, saved.segments[0].durationMs], [false, "interrupted", "here", 1, 300_000])
})

test("taking over goes by what is on disk, and leaves a partly synced recording as it is", async () => {
  const wav = meeting({ machine: "other" })
  wav.segments[0] = { ...wav.segments[0], file: "Meetings/Weekly/audio/a.wav", format: "wav" }
  const v = await vault(wav)
  await v.adapter.write("Meetings/Weekly/audio/a.wav", "x".repeat(5000))
  const first = (await v.manager.get(wav.id))!
  await first.takeOver()
  assert.equal((await v.adapter.read("Meetings/Weekly/audio/a.wav")), "x".repeat(5000))
  assert.equal((await v.manager.get(wav.id))!.durationMs, 300_000)

  const w = await vault(meeting({ machine: "other" }))
  const stale = (await w.manager.get(wav.id))!
  await w.write(meeting({ machine: "other", status: "ended", title: "Newer", updatedAt: "2027-01-01T02:00:00.000Z" }))
  await stale.takeOver()
  const now = (await w.manager.get(wav.id))!
  assert.deepEqual([now.status, now.meta.title, now.meta.machine], ["ended", "Newer", "other"])
})

const LATER = "2027-01-01T02:00:00.000Z"
const two = (over: Partial<MeetingMeta> = {}) => {
  const meta = meeting({ status: "ended", title: "Newer", updatedAt: LATER, ...over })
  return { ...meta, segments: [...meta.segments, { ...meta.segments[0], file: "Meetings/Weekly/audio/2.ogg", startMs: 300_000 }] }
}

test("a session whose meeting was replaced can change nothing any more", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const old = (await v.manager.get("m-20270101-abc123"))!
  await v.write(two())
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  const before = await v.text()
  assert.throws(() => old.editUtterance(old.utterances[0], "other words"), /重新读取/)
  await assert.rejects(old.nameSpeakers([]), /重新读取/)
  await assert.rejects(old.start(), /重新读取/)
  old.rename("Old")
  await old.saveNow()
  assert.equal(await v.text(), before)
})

test("a change saved before the sync was noticed gives way to it, whatever the other computer's clock says", async () => {
  for (const updatedAt of [LATER, "2020-01-01T00:00:00.000Z"]) {
    const v = await vault(meeting({ status: "ended" }))
    const session = (await v.manager.get("m-20270101-abc123"))!
    await v.write(two({ updatedAt }))
    session.setCollapsed(true)
    await session.saveNow()
    const now = (await v.manager.get(session.id))!
    assert.deepEqual([now.meta.title, now.meta.segments.length, (JSON.parse(await v.text()) as MeetingMeta).title], ["Newer", 2, "Newer"])
  }
})

test("starting or ending a meeting another computer has changed shows the change first", async () => {
  for (const act of ["start", "stop"] as const) {
    const v = await vault(meeting({ status: "interrupted", machine: "here" }))
    const session = (await v.manager.get("m-20270101-abc123"))!
    await v.write(two())
    const before = await v.text()
    await assert.rejects(session[act](), /重新读取/)
    assert.equal(await v.text(), before)
    assert.equal((await v.manager.get(session.id))!.meta.segments.length, 2)
  }
})

test("a change synced while the microphone opens does not cut the recording off from its session", async (t) => {
  const v = await vault(meeting({ status: "ended" }))
  const session = (await v.manager.get("m-20270101-abc123"))!
  let open: () => void = () => undefined
  const opened = new Promise<void>((resolve) => (open = resolve))
  t.mock.method(AudioCapture, "open", async () => (await opened, { sampleRate: 16000, channels: 1, deviceLabel: "", close: async () => undefined }))
  t.mock.method(SegmentRecorder, "create", async () => ({ write: () => undefined, close: async () => undefined }))
  const starting = session.start()
  await new Promise((resolve) => setTimeout(resolve, 30))
  await v.write(two())
  session.setCollapsed(true)
  await new Promise((resolve) => setTimeout(resolve, 30))
  open()
  await starting
  assert.deepEqual([session.readOnly, session.status], [false, "recording"])
  await session.stop()
  assert.equal((JSON.parse(await v.text()) as MeetingMeta).status, "ended")
  v.manager.shutdown()
})

test("minutes written while another computer changed the meeting are listed in the newer state", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const session = (await v.manager.get("m-20270101-abc123"))!
  const writing = session.generateMinutes("prompt", [])
  await v.write(two())
  await writing
  const saved = JSON.parse(await v.text()) as MeetingMeta
  assert.deepEqual([saved.title, saved.segments.length, saved.minutes.length], ["Newer", 2, 1])
})

test("a meeting folder renamed here or by another computer is still found", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const session = (await v.manager.get("m-20270101-abc123"))!
  await fs.rename(v.adapter.getFullPath("Meetings/Weekly"), v.adapter.getFullPath("Meetings/Moved"))
  await v.adapter.write("Meetings/Moved/meeting.json", JSON.stringify(two({ title: "Moved" })))
  await v.manager.refresh("Meetings/Moved/meeting.json")
  const moved = (await v.manager.get(session.id))!
  assert.deepEqual([moved.folder, moved.meta.title], ["Meetings/Moved", "Moved"])
  await fs.rename(v.adapter.getFullPath("Meetings/Moved"), v.adapter.getFullPath("Meetings/Again"))
  moved.folder = "Meetings/Again"
  await v.adapter.write("Meetings/Again/meeting.json", JSON.stringify(two({ title: "Again", updatedAt: "2027-01-01T03:00:00.000Z" })))
  await v.manager.refresh("Meetings/Again/meeting.json")
  assert.equal((await v.manager.get(session.id))!.meta.title, "Again")
})

test("recovering from a crash is news to the other computers", async () => {
  const v = await vault(meeting({ machine: "here" }))
  await v.manager.load()
  assert.notEqual((JSON.parse(await v.text()) as MeetingMeta).updatedAt, meeting({}).updatedAt)
})

test("a sync that finds a line open for editing is taken in once the edit is over", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const session = (await v.manager.get("m-20270101-abc123"))!
  session.editing = true
  await v.write(two())
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  assert.equal(v.manager.loaded(session.id), session)
  session.editing = false
  v.manager.settle()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal((await v.manager.get(session.id))!.meta.title, "Newer")
})

test("an older version's recording stays the other computer's when its audio arrives, until it has ended", async () => {
  const v = await vault(meeting({}))
  assert.ok((await v.manager.get("m-20270101-abc123"))!.elsewhere)
  await v.adapter.write("Meetings/Weekly/audio/Weekly audio 01.ogg", "x")
  const more = "[00:00:08] hello ^t8000-9000\n\n[00:00:10] more ^t10000-11000\n\n"
  await v.write(meeting({}), more)
  await v.manager.refresh("Meetings/Weekly/Weekly Raw transcript.md")
  const second = (await v.manager.get("m-20270101-abc123"))!
  assert.deepEqual([second.elsewhere, second.isLive, second.utterances.length], [true, false, 2])
  await v.write(two(), more)
  await v.manager.refresh("Meetings/Weekly/meeting.json")
  assert.equal((await v.manager.get(second.id))!.status, "ended")
})

test("a transcript that arrives after meeting.json is read; the same one again is no news", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const session = (await v.manager.get("m-20270101-abc123"))!
  const path = "Meetings/Weekly/Weekly Raw transcript.md"
  await v.manager.refresh(path)
  assert.equal(v.manager.loaded(session.id), session)
  await v.adapter.append(path, "[00:00:10] more ^t10000-11000\n\n")
  await v.manager.refresh(path)
  assert.equal((await v.manager.get(session.id))!.utterances.length, 2)
})

test("a meeting this computer was recording when it crashed is still recovered", async () => {
  const v = await vault(meeting({ machine: "here" }))
  await v.manager.load()
  const saved = JSON.parse(await v.text()) as MeetingMeta
  assert.deepEqual([saved.status, saved.segments.length], ["interrupted", 1])
})

test("stages another computer has still to summarize are left to it", async () => {
  const pending = { index: 1, startMs: 0, endMs: 300_000, trigger: "final", status: "running", attempts: 1, utterances: [8000] } as const
  const v = await vault(meeting({ machine: "other", status: "ended", summaries: [{ ...pending, utterances: [8000] }] }))
  const before = await v.text()
  const session = (await v.manager.get("m-20270101-abc123"))!
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual([v.calls.model, session.meta.summaries[0].status, (await v.text()) === before], [0, "pending", true])
  assert.equal(session.summarizeNow(), true, "asked for here, they are written here")
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(v.calls.model > 0)
})

test("files checked out with CRLF line ends read as they did", () => {
  const crlf = (text: string) => text.replace(/\n/g, "\r\n")
  const lines = "[00:00:08] **S2** hello ^t8000-9000\n\n[[Weekly#^a|00:00:10]] more ^t10000-11000\n"
  assert.deepEqual(parseTranscript(crlf(lines)), parseTranscript(lines))
  assert.equal(parseTranscript(crlf(lines)).length, 2)
  const note = `### Recording\n\`\`\`meeting-live\nid: m-1-a\n\`\`\`\n\n${summaryRegion("m-1-a", "text")}\n`
  assert.deepEqual(summaryRegions(crlf(note).split("\n")), summaryRegions(note.split("\n")))
  const [heading, fence] = crlf(note).split("\n")
  assert.ok(isCardHeading(heading, fence))
  assert.equal(withCardHeadings(crlf(note), "Recording"), crlf(note), "the heading that is there is seen")
  const bare = "x\n```meeting-live\nid: m-1-a\n```\n"
  assert.equal(withCardHeadings(crlf(bare), "Recording"), crlf(withCardHeadings(bare, "Recording")))
})

test("a meeting's name can be a folder on every system", () => {
  assert.equal(noteName(`${"x".repeat(59)}😀 tail.md`), "x".repeat(59), "an emoji at the limit is not cut in half")
  assert.equal(noteName("con.md"), "con meeting")
  assert.equal(noteName("con.notes.md"), "con meeting.notes")
  assert.equal(noteName("COM¹.md"), "COM¹ meeting")
  assert.equal(noteName("Contact.md"), "Contact")
  assert.equal(noteName("console.log.md"), "console.log")
})

test("a note renamed in case alone keeps its one folder, unless the file system holds another of that name", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const free = (base: string, current: string) => (v.store as unknown as { freeName(parent: string, base: string, current?: string): Promise<string> }).freeName("Meetings", base, current)
  assert.equal(await free("weekly", "Weekly"), "weekly")
  assert.equal(await free("weekly", "Other"), "weekly 2")
})

test("a recording never lands on a file the synced meeting.json does not know of", async () => {
  const v = await vault(meeting({ status: "ended" }))
  const next = () => v.store.audioFile("Meetings/Weekly", "Weekly", 2, "ogg", "en")
  const second = await next()
  await v.adapter.write(second, "x")
  assert.notEqual(await next(), second)
})

test("the microphone chosen on one computer does not stop another from recording", async () => {
  const kept = new Map<string, unknown>()
  const local = { loadLocalStorage: (key: string): unknown => kept.get(key) ?? null, saveLocalStorage: (key: string, value: unknown) => void kept.set(key, value) }
  const present = async () => ["usb"]
  assert.equal(await chosenMicrophone(local, "usb", present), "usb", "the choice made before it was kept per computer")
  assert.equal(await chosenMicrophone(local, "desk-of-the-other-mac", present), "")
  chooseMicrophone(local, "unplugged")
  assert.equal(await chosenMicrophone(local, "usb", present), "unplugged", "a choice made here is never replaced in silence")
  chooseMicrophone(local, "")
  assert.equal(await chosenMicrophone(local, "usb", present), "")
  assert.equal(machineId(local), machineId(local))
})
