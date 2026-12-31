import { isPluginActive } from "./active-request.ts"
import { setDueHandler } from "./due-handler.ts"
import { estimateContextTokens, getSessionInfo } from "./messages.ts"
import { matchesModel, modelKeyOf } from "./options.ts"
import { sendPrecompact, sendWarming } from "./requests.ts"
import { scheduleAt, stopForReason } from "./scheduler.ts"
import { validateSummary } from "./state.ts"
import type { Coordinator, SessionState } from "./types.ts"

export async function fireDue(ctx: any, coord: Coordinator, state: SessionState, isRetry = false) {
  if (!coord.opts.enabled || state.deleted || state.stopped) return
  if (isPluginActive(state)) return
  if (state.busy) {
    state.deferred = true
    state.deferredIsRetry = isRetry
    return
  }
  const generation = state.generation
  let info: any
  try {
    info = await getSessionInfo(ctx, state.sessionID)
  } catch (error) {
    stopForReason(coord, state, "session-missing", { cause: String(error) })
    return
  }
  if (info?.parentID) {
    stopForReason(coord, state, "child-session")
    return
  }
  if (info?.time?.archived) {
    stopForReason(coord, state, "archived")
    return
  }
  const key = modelKeyOf(info?.model)
  if (!matchesModel(coord.opts, key)) {
    stopForReason(coord, state, "model-not-matched", { model: key })
    return
  }
  state.modelKey = key
  state.agent = info?.agent
  const now = Date.now()
  if (state.windowEndsAt != null && now >= state.windowEndsAt) {
    stopForReason(coord, state, "window-expired", { hasSummary: !!state.pendingSummary })
    return
  }
  // 定时器被系统休眠或事件循环阻塞推迟超过一个完整间隔时，不追发，重新开始计时。
  if (state.nextDueAt != null && now - state.nextDueAt > coord.opts.intervalMs) {
    const lateMs = now - state.nextDueAt
    coord.log("missed warming slot; rescheduling instead of catching up", {
      sessionID: state.sessionID,
      lateMs,
      intervalMs: coord.opts.intervalMs,
    })
    state.deferred = false
    state.deferredIsRetry = false
    scheduleAt(coord, ctx, state, now + coord.opts.intervalMs, false)
    return
  }
  if (state.busy) {
    state.deferred = true
    state.deferredIsRetry = isRetry
    return
  }
  if (generation !== state.generation) return
  if (!isRetry) state.cycleCount++
  if (state.pendingSummary) {
    await validateSummary(ctx, coord, state, key, info?.agent)
    if (generation !== state.generation) return
  }
  let contextTokens = state.lastPromptTokens
  if (!contextTokens) {
    contextTokens = await estimateContextTokens(ctx, state.sessionID)
    if (contextTokens) state.lastPromptTokens = contextTokens
  }
  if (
    coord.opts.precompactEnabled &&
    !state.pendingSummary &&
    state.cycleCount >= coord.opts.precompactStartCycle &&
    contextTokens !== undefined &&
    contextTokens >= coord.opts.precompactThresholdTokens
  ) {
    coord.log("precompaction selected", {
      sessionID: state.sessionID,
      cycle: state.cycleCount,
      startCycle: coord.opts.precompactStartCycle,
      contextTokens,
    })
    await sendPrecompact(ctx, coord, state, generation)
    return
  }
  await sendWarming(ctx, coord, state, generation)
}

export async function maybeRunDeferred(ctx: any, coord: Coordinator, state: SessionState) {
  if (!state.deferred || state.busy || state.stopped || state.deleted) return
  const retry = state.deferredIsRetry
  state.deferred = false
  state.deferredIsRetry = false
  await fireDue(state.ctx ?? ctx, coord, state, retry)
}

setDueHandler((ctx, coord, state, isRetry) => fireDue(ctx, coord, state, isRetry))
