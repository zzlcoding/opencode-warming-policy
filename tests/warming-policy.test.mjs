import plugin from "../index.ts"
import { readFileSync, rmSync } from "node:fs"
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

function makeEnv(opts = {}, envOpts = {}) {
  const hooks = {}
  const storage = new Map()
  const info = {
    id: envOpts.sessionID ?? "ses_test",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "default" },
    agent: "build",
    tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    parentID: envOpts.parentID,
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
    generateSignals: [],
    abortedCount: 0,
    compactCalls: [],
    generateResult: "OK",
    failGenerate: 0,
    hangGenerate: false,
    generateDelayMs: 0,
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
      requestTimeout: "2000ms",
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
      generate: async ({ sessionID, prompt }, requestOptions = {}) => {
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
        const signal = requestOptions?.signal
        state.generateSignals.push(signal)
        if (state.hangGenerate) {
          if (!signal) throw new Error("generate called without AbortSignal")
          await new Promise((_, reject) => {
            const abort = () => {
              state.abortedCount++
              reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"))
            }
            if (signal.aborted) return abort()
            signal.addEventListener("abort", abort, { once: true })
          })
          return { text: "OK" }
        }
        if (state.generateDelayMs > 0) await sleep(state.generateDelayMs)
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

async function setup(opts, envOpts) {
  const env = makeEnv(opts, envOpts)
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
    const logLine = readFileSync(TEST_LOG, "utf8").split("\n")[0]
    const offsetMinutes = -new Date().getTimezoneOffset()
    const sign = offsetMinutes >= 0 ? "+" : "-"
    const absOffset = Math.abs(offsetMinutes)
    const expectedOffset = `${sign}${String(Math.floor(absOffset / 60)).padStart(2, "0")}:${String(absOffset % 60).padStart(2, "0")}`
    assert(
      new RegExp(`T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}${expectedOffset.replace("+", "\\+")} `).test(logLine),
      "log timestamp uses local timezone with offset",
    )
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
    // v2.7.0 在 session.compaction.started 时向原始历史追加 running compaction 消息
    env.state.messages.push({
      id: "msg_compaction_running",
      type: "compaction",
      status: "running",
      reason: "manual",
      summary: "",
      time: { created: Date.now() },
    })
    await env.startEvent({ type: "session.compaction.started", data: { sessionID: "ses_test", reason: "manual" } })
    const hookEvent = await env.compactionHook([
      { id: "msg_u1", role: "user", content: [{ type: "text", text: "hello" }] },
      { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "hi" }] },
    ])
    assert(
      hookEvent.result?.summary?.includes("## Objective"),
      "manual compaction reused summary even with running compaction message",
    )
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

  console.log("Test 13: child session is ignored without creating state or timer")
  {
    const env = await setup({}, { sessionID: "ses_child_ignore", parentID: "ses_parent" })
    env.state.generateCalls.length = 0
    await env.context()
    await sleep(200)
    assert(env.state.generateCalls.length === 0, "child session sends no warming request")
    assert(
      !env.state.storage.has("warming-policy/session/ses_child_ignore"),
      "child session does not persist state",
    )
    const logText = readFileSync(TEST_LOG, "utf8")
    assert(!logText.includes("ses_child_ignore"), "child session creates no state, timer, or log entry")
    await env.cleanup()
  }

  console.log("Test 14: archived event stops current warming; next normal activity resumes")
  {
    const env = await setup({ interval: "100ms", duration: "2000ms" })
    await env.context()
    await env.startEvent({ type: "session.archived", data: { sessionID: "ses_test" } })
    await sleep(180)
    assert(env.state.generateCalls.length === 0, "archived session stops before warming is sent")
    const logText = readFileSync(TEST_LOG, "utf8")
    assert(logText.includes("stopped warming for current idle window") && logText.includes("archived"), "archive stop reason logged")
    await env.context()
    await sleep(140)
    assert(env.state.generateCalls.length >= 1, "normal activity after archive resumes warming")
    await env.cleanup()
  }

  console.log("Test 15: request timeout aborts generate and stops after two failures")
  {
    const env = await setup({
      interval: "200ms",
      duration: "3000ms",
      requestTimeout: "100ms",
      retryRatio: 0.5,
      maxFailures: 2,
    })
    env.state.hangGenerate = true
    env.state.generateCalls.length = 0
    await env.context()
    await sleep(340)
    assert(env.state.generateCalls.length === 1, "first attempt sent and timed out")
    assert(env.state.abortedCount === 1, "first generate signal aborted on timeout")
    assert(env.state.generateSignals[0]?.aborted === true, "timeout aborts the AbortSignal passed to generate")
    await sleep(170)
    assert(env.state.generateCalls.length === 2, "retry sent after half interval")
    assert(env.state.abortedCount === 2, "second generate signal aborted on timeout")
    assert(env.state.generateSignals[1]?.aborted === true, "second timeout aborts its own signal")
    await sleep(300)
    assert(env.state.generateCalls.length === 2, "stopped after two consecutive aborted attempts")
    assert(env.state.abortedCount === 2, "no further underlying send after stop")
    await env.cleanup()
  }

  console.log("Test 16: normal activity and archive cancel in-flight request without counting failure")
  {
    const env = await setup({
      interval: "150ms",
      duration: "3000ms",
      requestTimeout: "2000ms",
      retryRatio: 0.5,
      maxFailures: 2,
    })
    env.state.hangGenerate = true
    await env.context()
    await sleep(180)
    assert(env.state.generateCalls.length === 1, "first warming request in flight")
    const logBeforeReset = readFileSync(TEST_LOG, "utf8").length
    await env.context()
    await sleep(20)
    assert(env.state.abortedCount === 1, "normal activity aborts in-flight warming")
    assert(env.state.generateSignals[0]?.aborted === true, "in-flight generate signal aborted on reset")
    await sleep(160)
    assert(env.state.generateCalls.length === 2, "only newly scheduled warming sent, no failure retry")
    await env.startEvent({ type: "session.archived", data: { sessionID: "ses_test" } })
    await sleep(20)
    assert(env.state.abortedCount === 2, "archive aborts in-flight warming")
    assert(env.state.generateSignals[1]?.aborted === true, "in-flight generate signal aborted on archive")
    const logAfter = readFileSync(TEST_LOG, "utf8").slice(logBeforeReset)
    assert(!logAfter.includes("warming request failed"), "cancellation is not counted as request failure")
    await env.cleanup()
  }

  console.log("Test 17: slow request completion reschedules instead of catching up immediately")
  {
    const env = await setup({ interval: "120ms", duration: "3000ms", requestTimeout: "1000ms" })
    env.state.generateDelayMs = 200
    await env.context()
    await sleep(150)
    assert(env.state.generateCalls.length === 1, "first warming request started")
    await sleep(220)
    assert(env.state.generateCalls.length === 1, "no immediate catch-up warming after slow completion")
    await sleep(150)
    assert(env.state.generateCalls.length === 2, "next warming scheduled from completion time")
    await env.cleanup()
  }

  console.log("Test 18: initial instructions baseline keeps summary; later update clears it")
  {
    const env = await setup({
      interval: "120ms",
      duration: "1500ms",
      precompactEnabled: true,
      precompactThresholdTokens: 5000,
    })
    await env.context()
    await sleep(270)
    const key = "warming-policy/session/ses_test"
    assert(env.state.storage.get(key)?.summary?.text, "summary exists before instructions event")
    await env.startEvent({
      type: "session.instructions.updated",
      data: { sessionID: "ses_test", delta: {} },
      metadata: { instructions: { initial: true } },
    })
    assert(env.state.storage.get(key)?.summary?.text, "initial instructions baseline keeps summary")
    await env.startEvent({
      type: "session.instructions.updated",
      data: { sessionID: "ses_test", delta: { foo: "bar" }, text: "update" },
    })
    assert(env.state.storage.get(key)?.summary === null, "real instructions update clears summary")
    await env.cleanup()
  }

  console.log("Test 19: compaction start aborts in-flight warming")
  {
    const env = await setup({ interval: "150ms", duration: "3000ms", requestTimeout: "2000ms" })
    env.state.hangGenerate = true
    await env.context()
    await sleep(180)
    assert(env.state.generateCalls.length === 1, "warming request in flight before compaction")
    await env.startEvent({ type: "session.compaction.started", data: { sessionID: "ses_test", reason: "manual" } })
    await sleep(20)
    assert(env.state.abortedCount === 1, "compaction start aborts in-flight warming")
    assert(env.state.generateSignals[0]?.aborted === true, "in-flight generate signal aborted on compaction")
    assert(env.state.generateCalls.length === 1, "no retry after compaction cancel")
    await env.cleanup()
  }

  console.log("Test 20: stale timer after event-loop stall reschedules instead of sending immediately")
  {
    const env = await setup({ interval: "100ms", duration: "3000ms" })
    await env.context()
    const blockUntil = Date.now() + 250
    while (Date.now() < blockUntil) {}
    await sleep(30)
    assert(env.state.generateCalls.length === 0, "late timer does not send immediately")
    const logText = readFileSync(TEST_LOG, "utf8")
    assert(logText.includes("missed warming slot"), "late timer reschedule logged")
    await sleep(150)
    assert(env.state.generateCalls.length >= 1, "warming sent after rescheduled interval")
    await env.cleanup()
  }

  console.log("All tests passed:", passed)
  process.exit(0)
} catch (e) {
  console.error(e)
  process.exit(1)
}
