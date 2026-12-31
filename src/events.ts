import { cancelActiveRequest, isPluginActive } from "./active-request.ts"
import { promptTokensOf } from "./messages.ts"
import { maybeRunDeferred } from "./runtime.ts"
import { clearTimer, stopForReason } from "./scheduler.ts"
import { clearSummary, getState, persistState, storageKey } from "./state.ts"
import type { Coordinator } from "./types.ts"

const INVALIDATION_EVENTS = new Set([
  "session.model.selected",
  "session.agent.selected",
  "session.revert.staged",
  "session.revert.cleared",
  "session.revert.committed",
  "session.instructions.updated",
  "session.message.content.updated",
  "session.skill.activated",
  "session.synthetic",
  "session.moved",
  "session.forked",
])

export async function handleEvent(ctx: any, coord: Coordinator, event: any) {
  const type = event?.type
  const sessionID = event?.data?.sessionID
  if (!sessionID) return
  const state = coord.states.get(sessionID)
  if (type === "session.created") return
  if (type === "session.archived") {
    if (!state) return
    state.ctx = ctx
    state.generation++
    stopForReason(coord, state, "archived")
    return
  }
  if (type === "session.execution.started") {
    if (!state) return
    state.ctx = ctx
    if (!isPluginActive(state)) state.busy = true
    return
  }
  if (
    type === "session.execution.succeeded" ||
    type === "session.execution.failed" ||
    type === "session.execution.interrupted"
  ) {
    if (!state) return
    state.ctx = ctx
    if (!isPluginActive(state)) {
      state.busy = false
      await maybeRunDeferred(ctx, coord, state)
    }
    return
  }
  if (type === "session.step.ended") {
    if (!state) return
    if (isPluginActive(state) || state.formalCompactionActive) return
    const tokens = event?.data?.tokens
    if (tokens) {
      const total = promptTokensOf(tokens)
      if (total > 0) state.lastPromptTokens = total
    }
    return
  }
  if (type === "session.compaction.started") {
    const s = state ?? getState(coord, sessionID)
    s.ctx = ctx
    s.formalCompactionActive = true
    s.formalCompactionReason = event?.data?.reason
    s.summaryInjectedForCompaction = false
    stopForReason(coord, s, "compaction-started", { compactionReason: event?.data?.reason })
    await persistState(ctx, coord, s)
    return
  }
  if (type === "session.compaction.ended") {
    if (!state) return
    state.ctx = ctx
    state.formalCompactionActive = false
    state.formalCompactionReason = undefined
    state.forceCompactRequestedAt = undefined
    await clearSummary(ctx, coord, state, "compaction-ended")
    stopForReason(coord, state, "compaction")
    return
  }
  if (type === "session.compaction.failed") {
    if (!state) return
    state.ctx = ctx
    state.formalCompactionActive = false
    state.formalCompactionReason = undefined
    state.forceCompactRequestedAt = undefined
    await clearSummary(ctx, coord, state, "compaction-failed")
    stopForReason(coord, state, "compaction-failed")
    return
  }
  if (type === "session.deleted") {
    const s = state ?? coord.states.get(sessionID)
    if (s) {
      s.deleted = true
      cancelActiveRequest(s, "session-deleted", coord.log)
      clearTimer(s)
      coord.states.delete(sessionID)
    }
    if (coord.opts.persistSummary) {
      try {
        await ctx.storage.remove(storageKey(sessionID))
      } catch {}
    }
    return
  }
  if (INVALIDATION_EVENTS.has(type) && state) {
    // 初始指令基线只是同步标识，不代表会话历史变化，不能因此清掉预压缩摘要。
    if (type === "session.instructions.updated" && event?.metadata?.instructions?.initial === true) return
    state.ctx = ctx
    await clearSummary(ctx, coord, state, type)
  }
}

export function attachEvents(ctx: any, coord: Coordinator, abort: AbortController) {
  ;(async () => {
    try {
      const iterable = (ctx.event as any).subscribe({ signal: abort.signal })
      for await (const event of iterable) {
        if (abort.signal.aborted) break
        try {
          await handleEvent(ctx, coord, event)
        } catch (error) {
          coord.log("event handler failed", { type: event?.type, cause: String(error) })
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        coord.log("event subscription failed", { cause: String(error) })
      }
    }
  })()
}
