// A recognizer writes a figure the way it was said ("一百二十天"), a summary in digits ("120 天"). This reads the spoken ones,
// so a figure is only flagged when the transcript has it in neither form.

const DIGITS: Record<string, number> = { 零: 0, 〇: 0, 幺: 1, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 1e4, 亿: 1e8 }

const DIGIT = "[零〇幺一二两三四五六七八九]"
/** A number as said: digits and units, digits written as figures among them, a decimal part, the unit after it. */
const RUN = new RegExp(`(?<![几数])(?:\\d+(?:\\.\\d+)?|${DIGIT}|十)(?:\\d+(?:\\.\\d+)?|${DIGIT}|[十百千万亿])*(?:点${DIGIT}+(?![十百千])[万亿]*)?`, "g")
const DECIMAL = new RegExp(`^(.*)点(${DIGIT}+)([万亿]*)$`)
/** Two digits side by side before a unit or after 十 are an estimate: 三四十 is 30 to 40, 十五六 is 15 to 16. */
const ESTIMATE = new RegExp(`(${DIGIT})(${DIGIT})(?=[十百千万亿])|(?<=十)(${DIGIT})(${DIGIT})$`)

const plain = (value: number) => String(Number(value.toFixed(6)))
const digitsOf = (run: string) => [...run].map((c) => DIGITS[c] ?? c).join("")

/** The value of a run with units, reading a bare last digit as people mean it: 三万五 is 35000, 一百二 is 120. */
function valueOf(run: string): number {
  let total = 0
  let section = 0
  let digit: number | undefined
  let unit = 1
  let zero = false
  for (const [token] of run.matchAll(/\d+(?:\.\d+)?|./g)) {
    if (token in UNITS) {
      const size = UNITS[token]
      if (size >= 1e4) {
        // 一亿两千万: the 万 closes its own section; 三千万亿 multiplies what is there.
        const closed = section + (digit ?? 0)
        if (closed === 0) total *= size
        else total += closed * size
        section = 0
      } else section += (digit ?? 1) * size
      digit = undefined
      unit = size
      zero = false
    } else {
      const value = DIGITS[token] ?? Number(token)
      if (value === 0) zero = true
      digit = value
    }
  }
  const last = digit ?? 0
  return total + section + (unit > 10 && !zero && last < 10 ? (last * unit) / 10 : last)
}

function addRun(run: string, after: string, found: Set<string>): void {
  const decimal = DECIMAL.exec(run)
  if (decimal) {
    const value = Number(`${plain(/[十百千万亿]/.test(decimal[1]) ? valueOf(decimal[1]) : Number(digitsOf(decimal[1])))}.${digitsOf(decimal[2])}`)
    const size = [...decimal[3]].reduce((n, c) => n * UNITS[c], 1)
    found.add(plain(value))
    if (size > 1) addScaled(value * size, found)
    // 三点五分 is a time.
    if (after.startsWith("分")) for (const part of [decimal[1], decimal[2]]) found.add(plain(Number(digitsOf(part))))
    return
  }
  const estimate = ESTIMATE.exec(run)
  if (estimate) {
    const [low, high] = estimate[1] ? [estimate[1], estimate[2]] : [estimate[3], estimate[4]]
    const rest = (digit: string) => run.slice(0, estimate.index) + digit + run.slice(estimate.index + 2)
    addRun(rest(low), after, found)
    addRun(rest(high), after, found)
    return
  }
  if (!/[十百千万亿]/.test(run)) {
    const digits = digitsOf(run)
    found.add(digits)
    if (!digits.includes(".")) found.add(plain(Number(digits)))
    // 五六个 is five or six.
    if (digits.length === 2) for (const d of digits) found.add(d)
    return
  }
  const value = valueOf(run)
  addScaled(value, found)
  // 一亿三千 is short for 一亿三千万.
  const short = /^(.*亿)([^零〇万]*千[^零〇万]*)$/.exec(run)
  if (short) addScaled(valueOf(`${short[1]}${short[2]}万`), found)
  const last = UNITS[run.at(-1)!]
  if (last) found.add(plain(value / last))
}

/** A large number also as it would be written with 万 or 亿 behind it. */
function addScaled(value: number, found: Set<string>): void {
  found.add(plain(value))
  if (value >= 1e4) found.add(plain(value / 1e4))
  if (value >= 1e6) found.add(plain(value / 1e8))
}

/** Every number said in words in `text`, in digits; the forms with a unit written out count too (三千五百万: 35000000, 3500, 0.35). */
export function spokenNumbers(text: string): Set<string> {
  const found = new Set<string>()
  const source = text
    .replace(/[\s,，]/g, "")
    .replace(/百分之百/g, "%100")
    .replace(/[百千万]分之/g, "%")
    .replace(/十分(?![钟之])/g, "")
  for (const match of source.matchAll(RUN)) {
    const run = match[0]
    const after = source.slice(match.index + run.length, match.index + run.length + 3)
    if (/^\d+(?:\.\d+)?$/.test(run)) {
      // Written in digits already; only what its context adds is of interest here.
      addContext(Number(run), after, found)
      continue
    }
    addRun(run, after, found)
    if (!run.includes("点")) addContext(/[十百千万亿]/.test(run) ? valueOf(run) : Number(digitsOf(run)), after, found)
  }
  if (/一半/.test(source)) found.add("50")
  if (source.includes("%100")) found.add("100")
  return found
}

/** What follows the number changes it: 三成五 is 35%, 两年半 is 2.5, 三点半 is 3:30, 26年 is 2026. */
function addContext(value: number, after: string, found: Set<string>): void {
  const share = /^成([一二三四五六七八九])?/.exec(after)
  if (share && value <= 10) found.add(plain(value * 10 + (share[1] ? DIGITS[share[1]] : 0)))
  if (/^年/.test(after) && value >= 20 && value < 100 && Number.isInteger(value)) found.add(String(2000 + value))
  if (/^点半/.test(after)) found.add("30")
  else if (/^.?半/.test(after)) found.add(plain(value + 0.5))
}
