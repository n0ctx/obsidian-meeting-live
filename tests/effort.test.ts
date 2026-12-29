import assert from "node:assert/strict"
import { test } from "node:test"
import { freeCheck, type CheckDeps } from "../src/accounts/check.ts"
import { accountLlmConfig } from "../src/accounts/llm.ts"
import { chooseLlmAccount, createAccount } from "../src/accounts/manage.ts"
import { readAccounts } from "../src/accounts/read.ts"
import { serviceDef } from "../src/accounts/services.ts"
import { chat, chatRequestBody, llmConfigProblem, type LlmConfig } from "../src/llm/client.ts"
import { EFFORT_CATALOG_URL, effortToSend, fetchEffortLevels, parseEffortLevels } from "../src/llm/effort.ts"
import { listModels } from "../src/llm/models.ts"
import { presetById, presetForUrl } from "../src/llm/presets.ts"

const effort = (...values: unknown[]) => ({ reasoning_options: [{ type: "toggle" }, { type: "effort", values }] })
const catalog = {
  "minimax-cn-coding-plan": { models: { "MiniMax-M4": effort("max", "low", "high"), "MiniMax-M3": { reasoning_options: [{ type: "toggle" }] }, unknown: {}, empty: { reasoning_options: [] }, broken: { reasoning_options: [{ type: "effort", values: null }] } } },
  "minimax-cn": { models: { "MiniMax-M4": effort("low"), "MiniMax-M4-Highspeed": effort("low", "ultra", 3, "low"), unknown: { reasoning_options: "x" } } },
}
const plan = () => createAccount([], serviceDef("minimax-plan")!, "")
const get = (body: unknown, status = 200) => async () => ({ status, text: typeof body === "string" ? body : JSON.stringify(body) })

test("levels come from the subscription's own list first, least thinking first, unknown words kept", () => {
  assert.deepEqual(parseEffortLevels(catalog, ["minimax-cn-coding-plan", "minimax-cn"]), { "MiniMax-M4": ["low", "high", "max"], "MiniMax-M3": [], "MiniMax-M4-Highspeed": ["low", "ultra"] })
  assert.deepEqual(parseEffortLevels(catalog, ["minimax-cn-coding-plan"], true), { "MiniMax-M4": ["none", "low", "high", "max"], "MiniMax-M3": [] }, "a switch is a level only beside others, and where the service says so")
  for (const odd of [null, [], "x", { "minimax-cn": null }, { "minimax-cn": { models: [] } }]) assert.deepEqual(parseEffortLevels(odd, ["minimax-cn"]), {})
})

test("the catalog is asked for without anything about the user, and a failure is not taken for an empty list", async () => {
  const calls: unknown[] = []
  await fetchEffortLevels(async (url, headers) => (calls.push([url, headers]), { status: 200, text: "{}" }), ["minimax-cn"])
  assert.deepEqual(calls, [[EFFORT_CATALOG_URL, {}]])
  for (const bad of [get("<html>"), get({}), get(catalog, 503), async () => Promise.reject(new Error("offline"))]) assert.equal(await fetchEffortLevels(bad, ["minimax-cn"]), undefined)
})

test("the level sent is one the model has; off is its lowest, since leaving it out means the most", () => {
  const levels = ["low", "high", "max"]
  assert.deepEqual(["off", "low", "medium", "high", "xhigh", "max", "odd"].map((w) => effortToSend(w, levels)), ["low", "low", "high", "high", "high", "max", "max"])
  assert.equal(effortToSend("minimal", levels), "low", "nothing below it")
  assert.deepEqual([effortToSend("max", undefined), effortToSend("off", undefined), effortToSend("high", [])], ["max", "low", undefined])
  assert.deepEqual([effortToSend("off", ["none", "low"]), effortToSend("low", ["none", "low"]), effortToSend("medium", ["low"])], ["none", "low", "low"])
})

test("the subscription sends the level and asks for JSON, never temperature or a thinking switch", () => {
  const account = { ...plan(), levels: { "MiniMax-M4": ["low", "max"], "MiniMax-M3": [] } }
  const body = (model: string, options = {}) => chatRequestBody(accountLlmConfig({ ...account, llm: { ...account.llm, effort: "max" } }, "sk-cp-1", model)!, [], options)
  assert.deepEqual(body("MiniMax-M4", { json: true }), { model: "MiniMax-M4", messages: [], stream: false, reasoning_effort: "max", response_format: { type: "json_object" } })
  assert.equal(body("MiniMax-M4", { effort: "off" }).reasoning_effort, "low", "tidying does not think at full depth")
  assert.equal("reasoning_effort" in body("MiniMax-M3"), false)
})

test("a pay-as-you-go key is refused before anything is sent, and an address alone never means the subscription", async () => {
  const account = plan()
  const none = { get: async () => assert.fail("asked"), post: async () => assert.fail("asked") } as unknown as CheckDeps
  for (const key of ["sk-api-abc", "eyJhbGciOi", "Bearer sk-api-abc", '"sk-api-abc"', " SK-API-abc"]) {
    await assert.rejects(chat(accountLlmConfig(account, key, "MiniMax-M4")!, [], none.post), /按量付费/)
    assert.match(JSON.stringify(await freeCheck(account, key, none)), /按量付费.*sk-cp-/)
    assert.equal((await listModels("minimax-plan", accountLlmConfig(account, key, "")!, none.get)).state, "wrongKey")
    assert.match(llmConfigProblem(accountLlmConfig(account, key, "MiniMax-M4")!) ?? "", /按量付费/)
  }
  assert.equal(llmConfigProblem(accountLlmConfig(account, "sk-cp-abc", "MiniMax-M4")!), undefined)
  assert.equal(presetForUrl("https://api.minimax.cn/v1").id, "minimax")
})

test("models are the ones the service lists now, in its order; none is written into the plugin", async () => {
  const account = plan()
  const config = accountLlmConfig(account, "sk-cp-1", "")!
  let asked: unknown
  const outcome = await listModels("minimax-plan", config, async (url, headers) => ((asked = [url, headers]), { status: 200, text: '{"data":[{"id":"MiniMax-M5"},{"id":"DeepSeek-Flash"},{"id":"MiniMax-M5"}]}' }))
  assert.deepEqual(asked, ["https://api.minimax.cn/v1/models", { Authorization: "Bearer sk-cp-1" }])
  assert.deepEqual(outcome, { state: "ok", models: ["MiniMax-M5", "DeepSeek-Flash"] })
  const settings = { accounts: [account], roles: { live: "", file: "", llm: { account: "", model: "x" } } }
  chooseLlmAccount(settings, account)
  assert.deepEqual(settings.roles.llm, { account: "minimax-plan", model: "" })
})

test("levels and the chosen level are read back from the settings; junk is dropped", () => {
  const stored = { ...plan(), llm: { effort: "ultra" }, levels: { "MiniMax-M4": ["low", 3, "ultra"], bad: "x" } }
  const [read] = readAccounts(JSON.parse(JSON.stringify([stored])))
  assert.deepEqual([read.llm.effort, read.levels], ["ultra", { "MiniMax-M4": ["low", "ultra"] }])
  assert.equal("levels" in readAccounts([{ ...stored, levels: [] }])[0], false)
  assert.equal(readAccounts([{ ...stored, llm: { effort: "extreme" } }])[0].llm.effort, "low")
})

const config = (preset: string, effort: string, levels?: string[]): LlmConfig => ({ preset: presetById(preset), baseUrl: "https://x.test/v1", apiKey: "k", model: "m", temperature: 0.2, effort, headers: {}, inputLimit: 1000, ...(levels && { levels }) })
const sent = (preset: string, effort: string, levels?: string[], options = {}) => chatRequestBody(config(preset, effort, levels), [], options).reasoning_effort

test("a known model gets a level it has, off included; an unknown one gets what was picked, or nothing where services reject it", () => {
  assert.deepEqual([sent("openai", "max", ["none", "low", "high"]), sent("openai", "off", ["none", "low", "high"]), sent("minimax", "off", ["low", "max"]), sent("openai", "high", []), sent("groq", "default", ["low", "high"])], ["high", "none", "low", undefined, undefined])
  assert.deepEqual([sent("custom", "xhigh"), sent("custom", "off"), sent("minimax-plan", "off"), sent("minimax", "off"), sent("custom", "minimal")], ["xhigh", undefined, "low", "low", "low"])
  assert.deepEqual([sent("kimi", "high"), sent("kimi", "medium", ["low", "high", "max"]), sent("kimi", "high", ["low", "high", "max"], { effort: "off" })], [undefined, "high", "low"])
})

test("a model thinking by a token budget is unknown, not without levels; a level called default is not one", () => {
  const models = { budget: { reasoning_options: [{ type: "toggle" }, { type: "budget_tokens", max: 9 }] }, groq: effort("none", "default", "low"), fixed: { reasoning_options: [{ type: "toggle" }] } }
  assert.deepEqual(parseEffortLevels({ p: { models } }, ["p"]), { groq: ["none", "low"], fixed: [] })
  assert.equal(readAccounts([{ ...plan(), llm: { effort: "default" } }])[0].llm.effort, "default")
})

test("DeepSeek keeps its own switch, and none is stored as off", () => {
  const levels = ["none", "low", "high", "max"]
  assert.deepEqual(chatRequestBody(config("deepseek", "max", levels), []).thinking, { type: "enabled" })
  assert.equal(sent("deepseek", "max", levels), "max")
  assert.deepEqual([sent("deepseek", "off", levels), chatRequestBody(config("deepseek", "off", levels), []).thinking], [undefined, { type: "disabled" }])
  assert.equal(readAccounts([{ ...plan(), llm: { effort: "none" } }])[0].llm.effort, "off")
})

test("a level the service turns down is lowered, then left out; other errors and other services' words are passed on at once", async () => {
  let count = 0
  const run = async (takes: (effort: unknown) => boolean, effort: string, status = 400, message = "Unsupported value: 'reasoning_effort'", address = ++count) => {
    const tried: unknown[] = []
    const reply = await chat({ ...config("custom", effort), baseUrl: `https://x${address}.test/v1` }, [], async (_url, _headers, body) => {
      const asked = (JSON.parse(body) as Record<string, unknown>).reasoning_effort
      tried.push(asked)
      return takes(asked) ? { status: 200, text: '{"choices":[{"message":{"content":"好"}}]}' } : { status, text: JSON.stringify({ error: { message } }) }
    }).catch((e: Error) => e.message)
    return [reply, tried]
  }
  assert.deepEqual(await run((e) => e === "high", "max"), ["好", ["max", "high"]])
  assert.deepEqual(await run((e) => e === undefined, "xhigh", 422), ["好", ["xhigh", "high", undefined]])
  assert.deepEqual(await run((e) => e === undefined, "low"), ["好", ["low", undefined]])
  assert.deepEqual((await run(() => false, "max"))[1], ["max", "high", undefined], "it ends")
  assert.deepEqual((await run(() => false, "max", 400, "context too long"))[1], ["max"])
  assert.deepEqual((await run(() => false, "max", 401))[1], ["max"])
  assert.deepEqual((await run((e) => e === undefined, "max", 400, "effort", 1))[1], ["high", undefined], "what was learned of max is kept")
  assert.deepEqual((await run((e) => e === undefined, "max", 400, "effort", 1))[1], [undefined])
})
