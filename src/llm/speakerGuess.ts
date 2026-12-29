// After a meeting the summary's model is asked whose voice each label is. People are named all the time while talking: they introduce
// themselves, are greeted, are asked by name. What the model proposes is checked here and then only offered: a name goes into the note
// when the user takes it, since a sentence put in the wrong mouth is worse than one said by "Speaker 3".
import type { Lang } from "../i18n/index.ts"
import { cleanName, type Voice } from "../meeting/speakerNames.ts"
import { speakerName } from "../meeting/speakers.ts"
import { formatClock, parseClock, type SpeakerGuess, type Utterance } from "../meeting/types.ts"
import type { ChatMessage } from "./client.ts"
import { transcriptLine, transcriptLines } from "./summary.ts"

/** A voice with fewer lines than this is a cough, an "嗯" or a slip of the recognizer: nobody needs its name. */
export const MIN_VOICE_LINES = 3
/** Input a request may use, whatever the model could take: names turn up early and around forms of address, not in every line. */
const MAX_INPUT_TOKENS = 50_000

const CONTRACT = `You work out who is speaking in a meeting. The transcript labels voices by number; you match labels to people, using only what the lines show.

What counts as evidence:
- someone introduces themselves ("我是…", "I'm …");
- someone is addressed by name, and the voice that answers right after, or was speaking right before, is that person;
- someone is introduced or handed the floor by name, and a voice takes over.

Rules:
- The name spoken in a line is hardly ever the name of the voice saying it: whoever says "林总，您看呢" is not 林总. Someone mentioned while absent is not a speaker.
- Give the person's name, or the form of address used for them (林总, 李老师, Dr. Smith). Never a role, a company or a description.
- Someone who says a name to others all through the meeting does not bear it.
- The list of known names may hold companies and people who are not there. Give a known name in full only when it was said that way; for "张总" give 张总.
- "t": copy the timestamp of the line that shows it best.
- One entry per label at most. Leave out every label you are not sure about; an empty list is a good answer.
- Reply with JSON only: {"speakers":[{"label":"","name":"","t":"00:00:00"}]}`

/** Forms of address and introductions, around which it shows who is who. */
const ADDRESS = /[\u3400-\u9fff](?:总|老师|博士|教授|主任|经理|律师|院长|所长|处长|董事长|先生|女士|哥|姐)|我是|我叫|我姓|介绍一下|\b(?:Mr|Ms|Mrs|Dr|Prof)\b|\bI'm\b|\bmy name\b/

const roughTokens = (text: string) => [...text].reduce((n, ch) => n + (ch.charCodeAt(0) < 0x80 ? 0.3 : 1), 4)

/** The lines worth reading within the budget, in order: all of them when they fit, else the opening, each voice's first lines, and those around names. */
export function pickLines(lines: Utterance[], voices: Pick<Voice, "id">[], known: string[], budget: number, lang: Lang): Utterance[] {
  const cost = lines.map((u) => roughTokens(transcriptLine(u, lang)))
  if (cost.reduce((a, b) => a + b, 0) <= budget) return lines
  const picked = new Set<number>()
  let used = 0
  const take = (from: number, to: number) => {
    for (let i = Math.max(0, from); i <= Math.min(lines.length - 1, to); i++) {
      if (picked.has(i) || used + cost[i] > budget) continue
      picked.add(i)
      used += cost[i]
    }
  }
  take(0, 40)
  for (const { id } of voices) for (const i of lines.flatMap((u, n) => (u.speaker === id ? [n] : [])).slice(0, 12)) take(i - 1, i + 1)
  lines.forEach((u, i) => (known.some((name) => u.text.includes(name)) || ADDRESS.test(u.text)) && take(i - 1, i + 2))
  return lines.filter((_, i) => picked.has(i))
}

export function guessBudget(inputLimit: number): number {
  return Math.min(MAX_INPUT_TOKENS, Math.floor(inputLimit * 0.7))
}

/** `lines` are of one stretch, where a label means one voice; `named` are the voices the user already named, as context. */
export function buildGuessMessages(title: string, lines: Utterance[], voices: Voice[], named: Voice[], known: string[], lang: Lang): ChatMessage[] {
  const label = (v: Pick<Voice, "id">) => speakerName(lang, v.id)
  const user = [
    `Meeting: ${title}`,
    `Known names: ${known.length ? known.join(", ") : "(none)"}`,
    ...(named.length ? [`Already identified: ${named.map((v) => `${label(v)} = ${v.name}`).join("; ")}`] : []),
    `Labels to identify: ${voices.map((v) => `${label(v)} (${v.lines.length} lines)`).join("; ")}`,
    "",
    "Transcript:",
    transcriptLines(lines, lang),
  ].join("\n")
  return [
    { role: "system", content: CONTRACT },
    { role: "user", content: user },
  ]
}

interface RawGuess {
  label: string
  name: string
  t: string
}

/** The model's proposals before any check; undefined when the reply cannot be read. */
export function parseGuesses(text: string): RawGuess[] | undefined {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  try {
    const list = (JSON.parse(text.slice(start, end + 1)) as { speakers?: unknown }).speakers
    if (!Array.isArray(list)) return undefined
    return list.flatMap((raw: unknown) => {
      const { label, name, t } = (raw ?? {}) as Record<string, unknown>
      return typeof name === "string" && typeof t === "string" && (typeof label === "string" || typeof label === "number") ? [{ label: String(label), name, t }] : []
    })
  } catch {
    return undefined
  }
}

const NOT_A_NAME = /说话人|speaker|unknown|未知|不详|主持人|投资人|创始人|股东|公司|[，。,;；:：？?！!]/i

/**
 * Whether a line has its own speaker say this name as theirs: "我是林舟", "我是远景的林舟", "I'm Bob". The name has to follow at once, but
 * for where the person is from, and nothing may hang on it: "我是跟林总说" and "我是林总的助理" are someone else.
 */
function introduces(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const before = /(?:(?:我是|我叫|我姓|这边是|这里是|叫我|我的名字是)\s*([^，。,.\s]{2,12}(?:的|资本|科技|投资|公司|集团|银行|基金|证券|创投|事务所|律所))?\s*|\b(?:I'm|I am|my name is|this is)\s+)$/i.exec(text.slice(0, at))
    if (before && !/[跟和给对找问替代帮听把被让说陪]/.test(before[1] ?? "") && /^(?:$|[\s，。,.、！!？?；;：:]|[啊呀哈吧呢]|来自|负责|今天|现在)/.test(text.slice(at + name.length))) return true
  }
  return false
}

const TITLES = "总|老师|博士|博|教授|主任|经理|律师|院长|所长|处长|董事长|董|工|先生|女士|哥|姐"

/**
 * How a line speaks of `name`: the name itself; the full known name for its given part ("晓丽"); or, where only the surname and a title
 * were said ("张总"), just that. Which 张 is meant is not in the words, so the known name is not put there.
 */
function spokenAs(text: string, name: string, known: boolean): string | undefined {
  if (text.includes(name)) return name
  if (!known || !/^[\u3400-\u9fff]{2,4}$/.test(name)) return undefined
  if ([...name].length > 2 && text.includes(name.slice(1))) return name
  return new RegExp(`${name[0]}(?:${TITLES})`).exec(text)?.[0]
}

/** How many lines away from the voice a name may be said and still be taken as meant for it. */
const NEAR = 2

/**
 * The proposals worth showing: for a voice that was asked about, a name said to it by someone else, or by itself as an introduction. The
 * line the model cites is preferred; when it does not hold the name, another that does is looked for. A voice that itself says the name
 * without introducing itself is talking to or about someone else, or is two people the recognizer took for one: neither may get the name.
 */
export function acceptGuesses(raw: RawGuess[], lines: Utterance[], voices: Voice[], known: string[]): SpeakerGuess[] {
  const accepted = new Map<string, SpeakerGuess>()
  for (const { label, name: written, t } of raw) {
    const id = /([A-Za-z0-9]{1,8})\s*$/.exec(label)?.[1]
    const voice = voices.find((v) => v.id === id)
    const name = cleanName(written)
    if (!voice || accepted.has(voice.id)) continue
    if ([...name].length < 2 || NOT_A_NAME.test(name) || /^\d+$/.test(name)) continue
    const isKnown = known.includes(name)
    const shows = (i: number): string | undefined => {
      const said = spokenAs(lines[i].text, name, isKnown)
      if (!said) return undefined
      if (lines[i].speaker === voice.id) return introduces(lines[i].text, said) ? said : undefined
      return lines.slice(Math.max(0, i - NEAR), i + NEAR + 1).some((u) => u.speaker === voice.id) ? said : undefined
    }
    const at = lines.flatMap((_, i) => (shows(i) ? [i] : []))
    if (at.length === 0) continue
    const cited = parseClock(t.replace(/[[\]]/g, "")) ?? -1
    const best = at.find((i) => formatClock(lines[i].startMs, true) === formatClock(cited, true)) ?? at.find((i) => lines[i].speaker === voice.id) ?? at[0]
    const said = shows(best)!
    const own = lines.flatMap((u) => (u.speaker === voice.id ? [{ text: u.text, said: spokenAs(u.text, name, isKnown) }] : [])).filter((u) => u.said)
    if (own.length && !own.some((u) => introduces(u.text, u.said!))) continue
    accepted.set(voice.id, { id: voice.id, from: voice.from, name: said, t: Math.round(lines[best].startMs) })
  }
  // One line cannot show two voices to be the same person: whom it meant is not known, so neither gets the name.
  const all = [...accepted.values()]
  return all.filter((g) => !all.some((o) => o !== g && o.name === g.name && o.t === g.t))
}
