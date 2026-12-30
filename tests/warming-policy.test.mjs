import plugin from "../index.ts"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TEST_LOG = join(tmpdir(), "warming-policy-test.log")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let passed = 0
function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT FAILED: " + msg)
  passed++
  console.log("  ok -", msg)
}

function makeEnv(opts = {}) {
  const hooks = {}
  const storage = new Map()
  const info = {
    id: "ses_test",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "default" },
    agent: "build",
    tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    parentID: undefined,
  }
  const messages = [
    { id: "msg_u1", type: "user", text: "hello" },
    {
      id: "msg_a1",
      type: "assistant",
      content: [{ type: "text", text: "hi" }],
      tokens: { input: 1000, output: 10, reasoning: 0, cache: { read: 9000, write: 0 } },
    },
  ]
  const queue = []
  let wake
  let closed = false
  const pushEvent = (ev) => {
    queue.push(ev)
    if (wake) {
      const w = wake
      wake = undefined
      w()
    }
  }
  const eventIterable = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        if (!queue.length) await new Promise((r) => (wake = r))
        while (queue.length) yield queue.shift()
      }
    },
  }
  const state = {
    hooks,
    storage,
    info,
    messages,
    generateCalls: [],
    compactCalls: [],
    generateResult: "OK",
    failGenerate: 0,
    hitMode: "hit",
    maxTokensSeen: [],
    eventPush: pushEvent,
    closeEvents: () => {
      closed = true
      if (wake) wake()
    },
  }
  const ctx = {
    options: {
      models: ["opencode-go/deepseek-v4.1-flash"],
      interval: "120ms",
      duration: "1200ms",
      precompactEnabled: false,
      blockBuiltinWarming: true,
      blockBuiltinBackgroundCompaction: true,
      persistSummary: true,
      logFile: TEST_LOG,
      ...opts,
    },
    session: {
      hook: async (name, cb) => {
        ;(hooks[name] ??= []).push(cb)
        return { dispose: async () => {} }
      },
      get: async ({ sessionID }) => {
        if (sessionID !== info.id) throw new Error("not found")
        return { ...info, tokens: JSON.parse(JSON.stringify(info.tokens)) }
      },
      context: async () => JSON.parse(JSON.stringify(messages)),
      generate: async ({ sessionID, prompt }) => {
        const event = {
          sessionID,
          agent: info.agent,
          model: info.model,
          system: [],
          options: {},
          tools: {},
          messages: [...messages, { role: "user", content: [{ type: "text", text: prompt }] }],
        }
        for (const cb of hooks.generate ?? []) await cb(event)
        state.maxTokensSeen.push(event.options.maxTokens)
        state.generateCalls.push(prompt)
        if (state.failGenerate > 0) {
          state.failGenerate--
          throw new Error("simulated network failure")
        }
        if (prompt.trim().startsWith("You MUST summarize")) {
          info.tokens.input += 1000
          info.tokens.cache.read += 9000
          return { text: "## Objective\n- test\n\n## Work State\n### Completed\n- done" }
        }
        if (state.hitMode === "hit") {
          info.tokens.input += 1
          info.tokens.cache.read += 1000
        } else {
          info.tokens.input += 1000
        }
        return { text: "OK" }
      },
      compact: async (input) => {
        state.compactCalls.push(input)
        return { id: "inbox_cmp" }
      },
    },
    event: {
      subscribe: ({ signal } = {}) => {
        signal?.addEventListener("abort", () => {
          state.closeEvents()
        })
        return eventIterable
      },
    },
    storage: {
      get: async (key) => (storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : undefined),
      set: async (key, value) => storage.set(key, JSON.parse(JSON.stringify(value))),
      remove: async (key) => storage.delete(key),
      scan: async () => ({ entries: [] }),
    },
  }

  async function context(fields = {}) {
    for (const cb of hooks.context ?? []) {
      await cb({
        sessionID: info.id,
        agent: info.agent,
        model: info.model,
        system: [],
        messages: [],
        options: {},
        tools: {},
        ...fields,
      })
    }
  }
  async function prompt(text = "new message") {
    for (const cb of hooks.prompt ?? []) {
      await cb({
        sessionID: info.id,
        messageID: "msg_new",
        prompt: { text },
        delivery: "steer",
      })
    }
  }
  async function generateHook(prompt, options = {}) {
    const event = {
      sessionID: info.id,
      agent: info.agent,
      model: info.model,
      system: [],
      options,
      tools: {},
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
    }
    for (const cb of hooks.generate ?? []) await cb(event)
    return event
  }
  async function compactionHook(messages = []) {
    const event = {
      sessionID: info.id,
      agent: info.agent,
      model: info.model,
      system: [],
      messages,
      options: {},
      tools: {},
    }
    for (const cb of hooks.compaction ?? []) await cb(event)
    return event
  }
  async function startEvent(ev) {
    state.eventPush(ev)
    await sleep(30)
  }
  return { ctx, state, context, prompt, generateHook, compactionHook, startEvent }
}

async function setup(opts) {
  const env = makeEnv(opts)
  const cleanup = await plugin.setup(env.ctx)
  await sleep(30)
  return { ...env, cleanup }
}

try {
  rmSync(TEST_LOG, { force: true })

  console.log("Test 1: normal warming, cache hit, builtin guard")
  {
    const env = await setup({})
    await env.context()
    await sleep(160)
    assert(env.state.generateCalls.length === 1, "one warming request sent after interval")
    assert(env.state.generateCalls[0].includes("Do not perform any work"), "warming prompt correct")
    let blocked = false
    try {
      await env.generateHook("This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK")
    } catch (e) {
      blocked = String(e.message).includes("blocked")
    }
    assert(blocked, "builtin warming prompt blocked")
    const ev = await env.generateHook("Hello from another plugin")
    assert(!!ev, "other generate prompt not blocked")
    await env.cleanup()
  }

  console.log("Test 2: failure retry half interval then stop after two failures")
  {
    const env = await setup({ interval: "200ms", duration: "1000ms", retryRatio: 0.5, maxFailures: 2 })
    env.state.failGenerate = 2
    await env.context()
    await sleep(230)
    assert(env.state.generateCalls.length === 1, "first failure counted")
    await sleep(140)
    assert(env.state.generateCalls.length === 2, "retried after half interval")
    await sleep(300)
    assert(env.state.generateCalls.length === 2, "stopped after two consecutive failures")
    await env.cleanup()
  }

  console.log("Test 3: two consecutive cache misses stop warming")
  {
    const env = await setup({ interval: "100ms", duration: "1000ms" })
    env.state.hitMode = "miss"
    env.state.generateCalls.length = 0
    await env.context()
    await sleep(260)
    assert(env.state.generateCalls.length >= 1, "warming sent")
    await sleep(200)
    assert(env.state.generateCalls.length === 2, "stopped after two misses")
    env.state.hitMode = "hit"
    await env.context()
    await sleep(150)
    assert(env.state.generateCalls.length === 3, "next normal activity resets warming")
    await env.cleanup()
  }

  console.log("Test 4: first cycle warms, second cycle precompacts, third cycle warms")
  {
    const env = await setup({
      interval: "200ms",
      duration: "2000ms",
      precompactEnabled: true,
      precompactStartCycle: 2,
      precompactThresholdTokens: 5000,
      precompactMaxOutputTokens: 1234,
    })
    env.state.generateCalls.length = 0
    await env.context()
    await sleep(250)
    assert(env.state.generateCalls.length === 1, "first cycle sends one request")
    assert(env.state.generateCalls[0].includes("Do not perform any work"), "first cycle is normal warming")
    await sleep(200)
    assert(env.state.generateCalls.length >= 2, "second cycle sends request")
    assert(env.state.generateCalls[1].startsWith("You MUST summarize"), "second cycle is summary prompt")
    assert(env.state.maxTokensSeen[1] === 1234, "summary maxTokens configured")
    const key = "warming-policy/session/ses_test"
    const rec = env.state.storage.get(key)
    assert(rec && rec.summary && rec.summary.text.includes("## Objective"), "summary persisted")
    await sleep(200)
    assert(env.state.generateCalls.length >= 3, "third cycle sends request")
    assert(env.state.generateCalls[2].includes("Do not perform any work"), "third request is warming")
    await env.cleanup()
  }

  console.log("Test 5: manual compaction injects persisted summary and stops warming; next normal resets")
  {
    const env = await setup({
      interval: "120ms",
      duration: "1500ms",
      precompactEnabled: true,
      precompactThresholdTokens: 5000,
    })
    await env.context()
    await sleep(270)
    const rec = env.state.storage.get("warming-policy/session/ses_test")
    assert(rec?.summary?.text, "summary exists before manual compaction")
    await env.startEvent({ type: "session.compaction.started", data: { sessionID: "ses_test", reason: "manual" } })
    const hookEvent = await env.compactionHook()
    assert(hookEvent.result?.summary?.includes("## Objective"), "manual compaction reused summary")
    await env.startEvent({ type: "session.compaction.ended", data: { sessionID: "ses_test", reason: "manual" } })
    const countAfterEnd = env.state.generateCalls.length
    await sleep(200)
    assert(env.state.generateCalls.length === countAfterEnd, "warming stopped after compaction")
    await env.context()
    await sleep(150)
    assert(env.state.generateCalls.length > countAfterEnd, "normal activity resumes warming")
    await env.cleanup()
  }

  console.log("Test 6: background compaction guard blocks when no formal start")
  {
    const env = await setup({ interval: "500ms", duration: "2000ms" })
    let blocked = false
    try {
      await env.compactionHook()
    } catch (e) {
      blocked = String(e.message).includes("blocked")
    }
    assert(blocked, "background compaction blocked")
    await env.cleanup()
  }

  console.log("Test 7: long gap prompt triggers compact before prompt and injects summary")
  {
    const env = await setup({
      interval: "100ms",
      duration: "200ms",
      persistSummary: true,
      compactOnReturnAfterDuration: true,
    })
    const key = "warming-policy/session/ses_test"
    env.state.storage.set(key, {
      summary: {
        text: "## Objective\n- persisted",
        createdAt: Date.now() - 10_000,
        baseLastMessageID: "msg_a1",
        modelKey: "opencode-go/deepseek-v4.1-flash",
        agent: "build",
        contextTokens: 10000,
        promptVersion: 1,
      },
      lastNormalAt: Date.now() - 10_000,
      windowEndsAt: Date.now() - 5000,
      lastMessageID: "msg_a1",
      modelKey: "opencode-go/deepseek-v4.1-flash",
      agent: "build",
      updatedAt: Date.now() - 10_000,
    })
    await env.prompt("I am back")
    assert(env.state.compactCalls.length === 1, "compact requested before prompt")
    await env.startEvent({ type: "session.compaction.started", data: { sessionID: "ses_test", reason: "auto" } })
    const ev = await env.compactionHook()
    assert(ev.result?.summary?.includes("persisted"), "persisted summary injected on return")
    await env.startEvent({ type: "session.compaction.ended", data: { sessionID: "ses_test", reason: "auto" } })
    await env.context()
    assert(env.state.storage.get(key)?.summary === null, "summary cleared after compaction")
    await env.cleanup()
  }

  console.log("Test 8: builtin background compaction guard waits for formal start event")
  {
    const env = await setup({ interval: "500ms", duration: "2000ms" })
    const p = (async () => {
      await sleep(30)
      await env.startEvent({ type: "session.compaction.started", data: { sessionID: "ses_test", reason: "auto" } })
    })()
    const ev = await env.compactionHook()
    await p
    assert(!ev.result, "formal compaction allowed without summary")
    await env.startEvent({ type: "session.compaction.ended", data: { sessionID: "ses_test", reason: "auto" } })
    await env.cleanup()
  }

  console.log("Test 9: precompactMaxOutputTokens=0 leaves host output limit untouched")
  {
    const env = await setup({
      interval: "120ms",
      duration: "1000ms",
      precompactEnabled: true,
      precompactThresholdTokens: 5000,
      precompactMaxOutputTokens: 0,
    })
    env.state.maxTokensSeen.length = 0
    await env.context()
    await sleep(160)
    assert(env.state.generateCalls[0].includes("Do not perform any work"), "first cycle warming before summary")
    await sleep(150)
    assert(env.state.generateCalls[1].startsWith("You MUST summarize"), "second cycle summary sent")
    assert(env.state.maxTokensSeen[1] === undefined, "host maxTokens not overridden")
    await env.cleanup()
  }

  console.log("Test 10: formal compaction recognized deterministically by message id")
  {
    const env = await setup({ interval: "500ms", duration: "2000ms" })
    const started = Date.now()
    const ev = await env.compactionHook([{ id: "msg_a1", role: "user", content: [{ type: "text", text: "hi" }] }])
    const elapsed = Date.now() - started
    assert(!ev.result, "formal compaction allowed without started event")
    assert(elapsed < 100, "deterministic tail match avoids timing wait")
    await env.cleanup()
  }

  console.log("Test 11: background compaction slice whose last id is not active tail is blocked")
  {
    const env = await setup({ interval: "500ms", duration: "2000ms" })
    let blocked = false
    try {
      await env.compactionHook([{ id: "msg_u1", role: "user", content: [{ type: "text", text: "hello" }] }])
    } catch (e) {
      blocked = String(e.message).includes("blocked")
    }
    assert(blocked, "background compaction blocked by message id mismatch")
    await env.cleanup()
  }

  console.log("Test 12: failure retry does not advance cycle count")
  {
    const env = await setup({
      interval: "200ms",
      duration: "2000ms",
      retryRatio: 0.5,
      maxFailures: 2,
      precompactEnabled: true,
      precompactStartCycle: 2,
      precompactThresholdTokens: 5000,
    })
    env.state.failGenerate = 1
    env.state.generateCalls.length = 0
    await env.context()
    await sleep(230)
    assert(env.state.generateCalls.length === 1, "first cycle attempt made and failed")
    assert(env.state.generateCalls[0].includes("Do not perform any work"), "first attempt is warming")
    await sleep(150)
    assert(env.state.generateCalls.length === 2, "retry sent")
    assert(env.state.generateCalls[1].includes("Do not perform any work"), "retry stays warming, not precompact")
    await sleep(150)
    assert(env.state.generateCalls.length >= 3, "next real cycle sent")
    assert(env.state.generateCalls[2].startsWith("You MUST summarize"), "second real cycle precompacts")
    await env.cleanup()
  }

  console.log("All tests passed:", passed)
  process.exit(0)
} catch (e) {
  console.error(e)
  process.exit(1)
}
