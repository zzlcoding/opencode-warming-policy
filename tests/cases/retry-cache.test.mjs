import { assert, setup, sleep } from "../helpers/harness.mjs"

export async function run() {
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

  console.log("Test 4: failure retry does not advance cycle count")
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
}
