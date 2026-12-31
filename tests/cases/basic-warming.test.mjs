import { assert, readLog, setup, sleep } from "../helpers/harness.mjs"

export async function run() {
  console.log("Test 1: normal warming, cache hit, builtin guard")
  {
    const env = await setup({})
    await env.context()
    await sleep(160)
    assert(env.state.generateCalls.length === 1, "one warming request sent after interval")
    assert(env.state.generateCalls[0].includes("Do not perform any work"), "warming prompt correct")
    const logLine = readLog().split("\n")[0]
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
}
