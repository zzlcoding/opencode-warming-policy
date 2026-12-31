import type { ActiveRequest, Coordinator, SessionState } from "./types.ts"

export function isPluginActive(state: SessionState) {
  return !!state.activeRequest || state.inFlightWarming || state.inFlightSummary
}

export function clearActiveRequest(state: SessionState, request: ActiveRequest) {
  if (state.activeRequest !== request) return
  state.activeRequest = undefined
  if (request.kind === "warming") {
    state.inFlightWarming = false
    if (state.ownKind === "warming") {
      state.ownKind = undefined
      state.ownPrompt = undefined
    }
  } else {
    state.inFlightSummary = false
    if (state.ownKind === "summary") {
      state.ownKind = undefined
      state.ownPrompt = undefined
    }
  }
}

export function cancelActiveRequest(state: SessionState, reason: string, log?: Coordinator["log"]) {
  const request = state.activeRequest
  if (!request) return
  if (!request.done) {
    request.cancelled = true
    request.cancelReason = reason
    const error = new Error(`warming-policy: cancelled (${reason})`)
    try {
      request.controller.abort(error)
    } catch {}
    try {
      request.reject(error)
    } catch {}
    log?.("cancelled in-flight request", {
      sessionID: state.sessionID,
      kind: request.kind,
      reason,
    })
  }
  clearActiveRequest(state, request)
}

export function beginActiveRequest(
  state: SessionState,
  kind: "warming" | "summary",
  prompt: string,
): ActiveRequest {
  const request: ActiveRequest = {
    id: ++state.requestSeq,
    kind,
    controller: new AbortController(),
    timedOut: false,
    cancelled: false,
    done: false,
    reject: () => {},
  }
  state.activeRequest = request
  if (kind === "warming") {
    state.inFlightWarming = true
    state.ownKind = "warming"
    state.ownPrompt = prompt
  } else {
    state.inFlightSummary = true
    state.ownKind = "summary"
    state.ownPrompt = prompt
  }
  return request
}

export async function generateWithRequest(
  ctx: any,
  coord: Coordinator,
  state: SessionState,
  request: ActiveRequest,
  prompt: string,
) {
  const label = request.kind === "summary" ? "precompaction summary" : "warming"
  const timeoutError = new Error(`${label} request timed out after ${coord.opts.requestTimeoutMs}ms`)
  const abortPromise = new Promise<never>((_, reject) => {
    request.reject = reject
  })
  const timer = setTimeout(() => {
    if (request.done || request.cancelled) return
    request.timedOut = true
    try {
      request.controller.abort(timeoutError)
    } catch {}
    try {
      request.reject(timeoutError)
    } catch {}
  }, coord.opts.requestTimeoutMs)
  timer.unref?.()
  try {
    // v2.7.0 的 ctx.session.generate 支持第二个参数 { signal }，abort 会中断 Effect 与底层请求/重试链。
    const generatePromise = Promise.resolve(
      ctx.session.generate({ sessionID: state.sessionID, prompt }, { signal: request.controller.signal }),
    )
    return await Promise.race([generatePromise, abortPromise])
  } finally {
    clearTimeout(timer)
  }
}
