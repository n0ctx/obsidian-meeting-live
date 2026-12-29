// A recognizer writes a figure the way it was said ("一百二十天"), a summary in digits ("120 天"). This reads the spoken ones,
// so a figure is only flagged when the transcript has it in neither form.

const DIGITS: Record<string, number> = { 零: 0, 〇: 0, 幺: 1, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 1e4, 亿: 1e8 }

const DIGIT = "[零〇幺一二两俩三四五六七八九]"
/** A number as said: digits and units, digits written as figures among them, a decimal part, the unit after it. */
const RUN = new RegExp(`(?<![几数])(?:\\d+(?:\\.\\d+)?|${DIGIT}|十)(?:\\d+(?:\\.\\d+)?|${DIGIT}|[十百千万亿])*(?:点${DIGIT}+(?![十百千])[万亿]*)?`, "g")
const DECIMAL = new RegExp(`^(.*)点(${DIGIT}+)([万亿]*)$`)
/** 年 after the number, or after the second of two years: 二二、二三年. */
const YEAR_AFTER = new RegExp(`^(?:年|[、，,到至和~—-](?:${DIGIT}|\\d){2}年)`)
/** Two digits side by side before a unit or after 十 are an estimate: 三四十 is 30 to 40, 十五六 is 15 to 16. */
const ESTIMATE = new RegExp(`(${DIGIT})(${DIGIT})(?=[十百千万亿])|(?<=十)(${DIGIT})(${DIGIT})$`)

/** 三四, 五六, 三五: two digits said side by side as a range. */
const isEstimate = (digits: string) => digits.length === 2 && (Number(digits[1]) - Number(digits[0]) === 1 || digits === "35") && digits[0] !== "0"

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
    // 五六个 is five or six, not 56.
    if (!isEstimate(digits)) found.add(digits)
    if (!digits.includes(".") && !isEstimate(digits)) found.add(plain(Number(digits)))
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
  // 一万五 may be written 1 万 5.
  const parts = new RegExp(`^(.+)[百千万亿](${DIGIT})$`).exec(run)
  if (parts) for (const part of [parts[1], parts[2]]) found.add(plain(/[十百千万亿]/.test(part) ? valueOf(part) : Number(digitsOf(part))))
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
    // Only what belongs to one number is joined: "3 亿", "1,200". Elsewhere a space or a new line ends it.
    .replace(/(?<=\d),(?=\d{3})|(?<=\d)[^\S\n]+(?=[十百千万亿成点年])/g, "")
    .replace(/百分之百/g, "%100")
    .replace(/[百千万]分之/g, "%")
    .replace(/十分(?![钟之])/g, "")
  for (const match of source.matchAll(RUN)) {
    const run = match[0]
    const after = source.slice(match.index + run.length, match.index + run.length + 5)
    if (/^\d+(?:\.\d+)?$/.test(run)) {
      // Written in digits already; only what its context adds is of interest here.
      addContext(run, Number(run), after, found)
      continue
    }
    addRun(run, after, found)
    if (!run.includes("点")) addContext(run, /[十百千万亿]/.test(run) ? valueOf(run) : Number(digitsOf(run)), after, found)
  }
  for (const m of source.matchAll(new RegExp(`(${DIGIT}+)[米块](${DIGIT})(?!${DIGIT}|[十百千万亿个])`, "g"))) found.add(`${Number(digitsOf(m[1]))}.${digitsOf(m[2])}`)
  if (/一半/.test(source)) found.add("50")
  if (source.includes("%100")) found.add("100")
  return found
}

/** What follows the number changes it: 三成五 is 35%, 两年半 is 2.5, 三点半 is 3:30, 26年 is 2026. */
function addContext(run: string, value: number, after: string, found: Set<string>): void {
  // 二六年 is a year, 二十六年 a stretch of time.
  const year = (n: number) => found.add(String((n < 50 ? 2000 : 1900) + n))
  if (YEAR_AFTER.test(after) && !/[十百千万亿点.]/.test(run)) {
    const digits = digitsOf(run)
    if (digits.length === 2 && (!isEstimate(digits) || value < 30)) year(value)
    // 二四二六年: from 2024 to 2026.
    else if (digits.length === 4 && !/^(?:19|20)/.test(digits)) for (const part of [digits.slice(0, 2), digits.slice(2)]) year(Number(part))
  }
  const share = /^成(?![是会要能得都没]|不(?!到))([一二三四五六七八九])?/.exec(after)
  if (share && value <= 10) found.add(plain(value * 10 + (share[1] ? DIGITS[share[1]] : 0)))
  if (/^点半/.test(after)) found.add("30")
  else if (/^[个年天倍块米吨岁]半/.test(after)) found.add(plain(value + 0.5))
}
