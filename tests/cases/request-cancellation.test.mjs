import { assert, readLog, setup, sleep } from "../helpers/harness.mjs"

export async function run() {
  console.log("Test 16: request timeout aborts generate and stops after two failures")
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

  console.log("Test 17: normal activity and archive cancel in-flight request without counting failure")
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
    const logBeforeReset = readLog().length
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
    const logAfter = readLog().slice(logBeforeReset)
    assert(!logAfter.includes("warming request failed"), "cancellation is not counted as request failure")
    await env.cleanup()
  }

  console.log("Test 18: slow request completion reschedules instead of catching up immediately")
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
    const logText = readLog()
    assert(logText.includes("missed warming slot"), "late timer reschedule logged")
    await sleep(150)
    assert(env.state.generateCalls.length >= 1, "warming sent after rescheduled interval")
    await env.cleanup()
  }
}
