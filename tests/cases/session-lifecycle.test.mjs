import { assert, readLog, setup, sleep } from "../helpers/harness.mjs"

export async function run() {
  console.log("Test 14: child session is ignored without creating state or timer")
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
    const logText = readLog()
    assert(!logText.includes("ses_child_ignore"), "child session creates no state, timer, or log entry")
    await env.cleanup()
  }

  console.log("Test 15: archived event stops current warming; next normal activity resumes")
  {
    const env = await setup({ interval: "100ms", duration: "2000ms" })
    await env.context()
    await env.startEvent({ type: "session.archived", data: { sessionID: "ses_test" } })
    await sleep(180)
    assert(env.state.generateCalls.length === 0, "archived session stops before warming is sent")
    const logText = readLog()
    assert(
      logText.includes("stopped warming for current idle window") && logText.includes("archived"),
      "archive stop reason logged",
    )
    await env.context()
    await sleep(140)
    assert(env.state.generateCalls.length >= 1, "normal activity after archive resumes warming")
    await env.cleanup()
  }
}
