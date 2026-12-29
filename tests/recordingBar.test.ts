import assert from "node:assert/strict"
import { test } from "node:test"
import type { MeetingSession } from "../src/meeting/session.ts"
import { blockLine, SightWatch } from "../src/ui/recordingBar.ts"

const meeting = (status = "recording") => ({ status }) as unknown as MeetingSession

test("a recording whose note goes off screen is told of once, and only if the note had been on screen", () => {
  const watch = new SightWatch()
  const first = meeting()
  assert.equal(watch.update(first, false), false, "started from elsewhere: nothing was closed")
  assert.equal(watch.update(first, true), false)
  assert.equal(watch.update(first, false), true)
  assert.equal(watch.update(first, true), false)
  assert.equal(watch.update(first, false), false, "going back and forth between notes is no news")

  const next = meeting()
  assert.equal(watch.update(next, false), false, "the note seen before was another meeting's")
  watch.update(next, true)
  assert.equal(watch.update(next, false), true, "each meeting is told of")

  const slow = meeting("idle") as { status: string } & MeetingSession
  assert.equal(watch.update(slow, true), false, "record was pressed; the microphone is still opening")
  assert.equal(watch.update(slow, false), false)
  ;(slow as { status: string }).status = "recording"
  assert.equal(watch.update(slow, false), true, "closed before the first sound")

  const paused = meeting("paused")
  watch.update(paused, true)
  assert.equal(watch.update(paused, false), false, "nothing is being recorded")
  assert.equal(watch.update(undefined, false), false)
})

test("the way back leads to the meeting's own block", () => {
  const note = "# 会\n\n```meeting-live\nid: m-1\n```\n\n```meeting-live\nid: m-12\n```\n"
  assert.equal(blockLine(note, "m-1"), 2)
  assert.equal(blockLine(note, "m-12"), 6)
  assert.equal(blockLine("no block", "m-1"), 0)
})
