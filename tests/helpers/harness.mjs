import plugin from "../../index.ts"
import { readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const TEST_LOG = join(tmpdir(), "warming-policy-test.log")
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let passed = 0

export function getPassed() {
  return passed
}

export function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT FAILED: " + msg)
  passed++
  console.log("  ok -", msg)
}

export function resetTestLog() {
  rmSync(TEST_LOG, { force: true })
}

export function readLog() {
  try {
    return readFileSync(TEST_LOG, "utf8")
  } catch {
    return ""
  }
}

export function makeEnv(opts = {}, envOpts = {}) {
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

export async function setup(opts, envOpts) {
  const env = makeEnv(opts, envOpts)
  const cleanup = await plugin.setup(env.ctx)
  await sleep(30)
  return { ...env, cleanup }
}
