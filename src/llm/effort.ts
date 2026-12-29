// How deep each model can be told to think. Services list their models but not their levels, so those come from models.dev,
// a public catalog kept by the OpenCode project: one GET for the whole file, without a key or anything about the user.
import type { HttpGet } from "./client.ts"

export const EFFORT_CATALOG_URL = "https://models.dev/api.json"

/** From least to most thinking; a level the catalog names and this list does not is still offered, after these. */
const SCALE = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
const rank = (level: string) => (SCALE.includes(level) ? SCALE.indexOf(level) : SCALE.length)

/** Whether a level names an amount of thinking every version of the plugin knows how to rank. */
export const isKnownLevel = (value: unknown): value is string => SCALE.includes(value as string)

/** Picked instead of a level: nothing is sent and the service decides. Groq lists the same word as a level. */
export const SERVICE_DEFAULT = "default"

export const isEffortLevel = (value: unknown): value is string => typeof value === "string" && /^[a-z]{2,12}$/.test(value) && value !== SERVICE_DEFAULT

/** Levels by model id, "none" among them where thinking can be switched off; a model with an empty list thinks, or does not, whatever it is told. */
export type EffortLevels = Record<string, string[]>

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {})

/**
 * The levels of the models the catalog lists under `providers`; the first provider that lists a model decides. With `switchIsNone` a model
 * that has levels and a switch gets "none" too, for services that document it as off.
 */
export function parseEffortLevels(json: unknown, providers: readonly string[], switchIsNone = false): EffortLevels {
  const levels: EffortLevels = {}
  for (const provider of providers) {
    for (const [id, model] of Object.entries(record(record(record(json)[provider]).models))) {
      const options = record(model).reasoning_options
      // An entry that says nothing, or nothing readable, leaves the model unknown: taken for "no levels", the model would think its most.
      if (id in levels || !Array.isArray(options) || options.length === 0) continue
      const effort = options.map(record).filter((o) => o.type === "effort")
      const values = effort.flatMap((o) => (Array.isArray(o.values) ? (o.values as unknown[]) : [])).filter(isEffortLevel)
      if (effort.length > 0 && values.length === 0) continue
      // Told by a token budget, which is not sent; some services turn a level into one (Gemini), so it is not "no levels" either.
      if (effort.length === 0 && options.some((o) => record(o).type === "budget_tokens")) continue
      if (switchIsNone && values.length > 0 && options.some((o) => record(o).type === "toggle")) values.push("none")
      levels[id] = [...new Set(values)].sort((a, b) => rank(a) - rank(b))
    }
  }
  return levels
}

/** Fetches the catalog; undefined when it cannot be had, so that what is known already stays. */
export async function fetchEffortLevels(get: HttpGet, providers: readonly string[], switchIsNone = false): Promise<EffortLevels | undefined> {
  try {
    const response = await get(EFFORT_CATALOG_URL, {})
    if (response.status !== 200) return undefined
    const levels = parseEffortLevels(JSON.parse(response.text), providers, switchIsNone)
    return Object.keys(levels).length > 0 ? levels : undefined
  } catch {
    return undefined
  }
}

/** Offered while a model's levels are not known; one the service turns down is lowered when it is sent (client.ts). */
export const COMMON_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"]

/** Whether a level asks for more thinking than "high", the most that nearly every service knows. */
export const aboveHigh = (level: string): boolean => rank(level) > rank("high")

/**
 * The level to send: the one asked for if the model has it, else the nearest below, else its lowest. "off" is the lowest too ("none"
 * where the model has it), since leaving the level out means the most thinking at MiniMax. "medium" becomes "high" where there is no
 * medium, as DeepSeek itself reads it. Undefined, so nothing is sent, for a model without levels.
 */
export function effortToSend(wanted: string, levels: readonly string[] | undefined): string | undefined {
  if (wanted === SERVICE_DEFAULT) return undefined
  const known = levels ?? COMMON_LEVELS
  if (wanted === "off" || known.includes(wanted)) return wanted === "off" ? known[0] : wanted
  if (wanted === "medium" && known.includes("high")) return "high"
  return [...known].reverse().find((level) => rank(level) < rank(wanted)) ?? known[0]
}
