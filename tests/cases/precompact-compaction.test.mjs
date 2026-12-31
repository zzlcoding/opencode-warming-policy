import { assert, readLog, setup, sleep } from "../helpers/harness.mjs"

export async function run() {
  console.log("Test 5: first cycle warms, second cycle precompacts, third cycle warms")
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

  console.log("Test 6: manual compaction injects persisted summary and stops warming; next normal resets")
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

  console.log("Test 7: background compaction guard blocks when no formal start")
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

  console.log("Test 8: long gap prompt triggers compact before prompt and injects summary")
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

  console.log("Test 9: builtin background compaction guard waits for formal start event")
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

  console.log("Test 10: precompactMaxOutputTokens=0 leaves host output limit untouched")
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

  console.log("Test 11: formal compaction recognized deterministically by message id")
  {
    const env = await setup({ interval: "500ms", duration: "2000ms" })
    const started = Date.now()
    const ev = await env.compactionHook([{ id: "msg_a1", role: "user", content: [{ type: "text", text: "hi" }] }])
    const elapsed = Date.now() - started
    assert(!ev.result, "formal compaction allowed without started event")
    assert(elapsed < 100, "deterministic tail match avoids timing wait")
    await env.cleanup()
  }

  console.log("Test 12: background compaction slice whose last id is not active tail is blocked")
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

  console.log("Test 13: initial instructions baseline keeps summary; later update clears it")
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
}
