import { cancelActiveRequest } from "./active-request.ts"
import { MAX_TIMER_MS } from "./constants.ts"
import { runDueHandler } from "./due-handler.ts"
import { formatLocalTime } from "./logger.ts"
import type { Coordinator, SessionState } from "./types.ts"

export function clearTimer(state: SessionState) {
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = null
  }
}

export function scheduleAt(
  coord: Coordinator,
  ctx: any,
  state: SessionState,
  dueAt: number,
  isRetry = false,
) {
  clearTimer(state)
  if (!coord.opts.enabled || state.stopped || state.deleted) {
    state.nextDueAt = null
    return
  }
  const now = Date.now()
  let at = dueAt
  if (state.windowEndsAt != null && at > state.windowEndsAt) at = state.windowEndsAt
  const delay = Math.max(0, at - now)
  state.nextDueAt = dueAt
  state.timerIsRetry = isRetry
  if (delay > MAX_TIMER_MS) {
    state.timer = setTimeout(() => {
      state.timer = null
      scheduleAt(coord, ctx, state, dueAt, isRetry)
    }, MAX_TIMER_MS)
  } else {
    state.timer = setTimeout(() => {
      state.timer = null
      void runDueHandler(ctx, coord, state, state.timerIsRetry)
    }, delay)
  }
  state.timer?.unref?.()
}

export function stopForReason(
  coord: Coordinator,
  state: SessionState,
  reason: string,
  extra?: Record<string, unknown>,
) {
  clearTimer(state)
  cancelActiveRequest(state, reason, coord.log)
  state.stopped = true
  state.stopReason = reason
  state.nextDueAt = null
  state.deferred = false
  state.deferredIsRetry = false
  coord.log("stopped warming for current idle window", { sessionID: state.sessionID, reason, ...extra })
}

export async function handleFailure(
  ctx: any,
  coord: Coordinator,
  state: SessionState,
  generation: number,
  kind: "warming" | "precompact" | "summary",
  error: unknown,
) {
  if (state.deleted || generation !== state.generation) return
  state.consecutiveFailures++
  coord.log(`${kind} request failed`, {
    sessionID: state.sessionID,
    attempt: state.consecutiveFailures,
    maxFailures: coord.opts.maxFailures,
    cause: error instanceof Error ? error.message : String(error),
  })
  if (state.consecutiveFailures >= coord.opts.maxFailures) {
    stopForReason(coord, state, "max-failures", { failures: state.consecutiveFailures })
    return
  }
  const retryDelay = Math.max(1, Math.round(coord.opts.intervalMs * coord.opts.retryRatio))
  const dueAt = Date.now() + retryDelay
  if (state.windowEndsAt != null && dueAt >= state.windowEndsAt) {
    stopForReason(coord, state, "retry-outside-window", { dueAt: formatLocalTime(new Date(dueAt)) })
    return
  }
  coord.log("scheduling retry after failure", {
    sessionID: state.sessionID,
    retryInMs: retryDelay,
    dueAt: formatLocalTime(new Date(dueAt)),
  })
  scheduleAt(coord, ctx, state, dueAt, true)
}
