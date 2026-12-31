import { cancelActiveRequest } from "./active-request.ts"
import { formatLocalTime } from "./logger.ts"
import {
  contextLastMessage,
  getSessionInfo,
  isKeepaliveLike,
  lastRequestMessageID,
  lastUserText,
  normalizePrompt,
  sleep,
} from "./messages.ts"
import { matchesModel, modelKeyOf } from "./options.ts"
import { clearTimer, scheduleAt, stopForReason } from "./scheduler.ts"
import { clearSummary, getState, loadPersisted, persistState, validateSummary } from "./state.ts"
import type { Coordinator } from "./types.ts"

export async function handleNormalContext(ctx: any, coord: Coordinator, event: any) {
  const sessionID = event?.sessionID
  if (!sessionID || !coord.opts.enabled) return
  const key = modelKeyOf(event?.model)
  if (!matchesModel(coord.opts, key)) {
    const existing = coord.states.get(sessionID)
    if (existing && !existing.stopped) {
      existing.ctx = ctx
      stopForReason(coord, existing, "model-not-matched", { model: key || "unknown" })
    }
    return
  }
  // 子会话和已归档会话在创建状态前直接忽略，不调度计时器也不写持久化记录
  let info: any
  try {
    info = await getSessionInfo(ctx, sessionID)
  } catch (error) {
    coord.log("failed to inspect session; skipping normal activity", {
      sessionID,
      cause: String(error),
    })
    return
  }
  if (info?.parentID) {
    const existing = coord.states.get(sessionID)
    if (existing) {
      existing.ctx = ctx
      cancelActiveRequest(existing, "child-session", coord.log)
      clearTimer(existing)
      existing.stopped = true
      coord.states.delete(sessionID)
      coord.log("ignored child session and removed state", {
        sessionID,
        reason: "child-session",
      })
    }
    return
  }
  if (info?.time?.archived) {
    const existing = coord.states.get(sessionID)
    if (existing) {
      existing.ctx = ctx
      existing.generation++
      stopForReason(coord, existing, "archived")
    }
    return
  }
  const state = getState(coord, sessionID)
  state.ctx = ctx
  await loadPersisted(ctx, coord, state)
  const now = Date.now()
  if (state.lastNormalAt && now - state.lastNormalAt < 100 && state.nextDueAt != null) return
  state.generation++
  cancelActiveRequest(state, "normal-activity", coord.log)
  clearTimer(state)
  state.lastNormalAt = now
  state.windowEndsAt = now + coord.opts.durationMs
  state.nextDueAt = null
  state.consecutiveFailures = 0
  state.consecutiveMisses = 0
  state.cycleCount = 0
  state.stopped = false
  state.stopReason = undefined
  state.deferred = false
  state.deferredIsRetry = false
  state.modelKey = key
  state.agent = event?.agent
  const pendingForce =
    state.forceCompactRequestedAt && now - state.forceCompactRequestedAt < 60_000
  if (state.pendingSummary && !pendingForce) {
    await clearSummary(ctx, coord, state, "normal-activity")
  }
  scheduleAt(coord, ctx, state, now + coord.opts.intervalMs)
  await persistState(ctx, coord, state)
  coord.log("normal activity recorded", {
    sessionID,
    model: key,
    intervalMs: coord.opts.intervalMs,
    windowEndsAt: formatLocalTime(new Date(state.windowEndsAt)),
  })
}

export async function handlePromptHook(ctx: any, coord: Coordinator, event: any) {
  const sessionID = event?.sessionID
  if (!sessionID || !coord.opts.enabled) return
  const state = getState(coord, sessionID)
  state.ctx = ctx
  await loadPersisted(ctx, coord, state)
  if (!state.lastNormalAt) return
  const now = Date.now()
  if (now - state.lastNormalAt < coord.opts.durationMs) return
  if (!coord.opts.compactOnReturnAfterDuration || !state.pendingSummary) return
  let info: any
  try {
    info = await getSessionInfo(ctx, sessionID)
  } catch {
    return
  }
  if (info?.parentID || info?.time?.archived) return
  const key = modelKeyOf(info?.model)
  if (!matchesModel(coord.opts, key)) return
  if (!(await validateSummary(ctx, coord, state, key, info?.agent))) return
  const compactFn = (ctx.session as any).compact
  if (typeof compactFn !== "function") {
    coord.log("compact API unavailable; cannot compact before prompt", { sessionID })
    return
  }
  state.forceCompactRequestedAt = now
  coord.log("triggering formal compaction before prompt after long gap", {
    sessionID,
    gapMs: now - state.lastNormalAt,
    durationMs: coord.opts.durationMs,
  })
  try {
    await compactFn.call(ctx.session, { sessionID, delivery: "steer" })
  } catch (error) {
    state.forceCompactRequestedAt = undefined
    coord.log("failed to request compaction before prompt", { sessionID, cause: String(error) })
  }
}

export async function handleGenerateHook(ctx: any, coord: Coordinator, event: any) {
  if (!coord.opts.enabled) return
  const sessionID = event?.sessionID
  if (!sessionID) return
  const key = modelKeyOf(event?.model)
  if (!matchesModel(coord.opts, key)) return
  const state = getState(coord, sessionID)
  state.ctx = ctx
  const text = lastUserText(event?.messages)
  const normalized = normalizePrompt(text)
  const ownWarm = state.inFlightWarming && state.ownKind === "warming"
  const ownSummary = state.inFlightSummary && state.ownKind === "summary"
  if (ownSummary) {
    if (coord.opts.precompactMaxOutputTokens > 0 && event?.options && typeof event.options === "object") {
      try {
        event.options.maxTokens = coord.opts.precompactMaxOutputTokens
      } catch {}
    }
    return
  }
  if (ownWarm) return
  if (coord.opts.blockBuiltinWarming && isKeepaliveLike(text, coord.opts)) {
    coord.log("blocked builtin warming request", {
      sessionID,
      model: modelKeyOf(event?.model),
      promptPreview: normalized.slice(0, 120),
    })
    throw new Error("warming-policy: blocked built-in warming request")
  }
}

export async function handleCompactionHook(ctx: any, coord: Coordinator, event: any) {
  if (!coord.opts.enabled) return
  const sessionID = event?.sessionID
  if (!sessionID) return
  const state = getState(coord, sessionID)
  state.ctx = ctx
  await loadPersisted(ctx, coord, state)
  const key = modelKeyOf(event?.model)
  if (key && !matchesModel(coord.opts, key) && !state.pendingSummary) return
  const forced =
    !!state.forceCompactRequestedAt && Date.now() - state.forceCompactRequestedAt < 120_000
  const messages = Array.isArray(event?.messages) ? event.messages : []
  const hookLastID = lastRequestMessageID(messages)
  const activeLastID = await contextLastMessage(ctx, sessionID)
  // 正式压缩传入完整当前上下文，最后一条真实对话消息与过滤后的 session.context 末尾一致；
  // 内置 background precompute 传入的是 anchor 之前的切片，最后一条消息 ID 早于当前上下文末尾。
  const matchesActiveTail = !!hookLastID && !!activeLastID && hookLastID === activeLastID
  let formal = state.formalCompactionActive || forced || matchesActiveTail
  if (!formal) {
    await sleep(300)
    formal =
      state.formalCompactionActive ||
      (!!state.forceCompactRequestedAt && Date.now() - state.forceCompactRequestedAt < 120_000)
  }
  if (!formal) {
    if (coord.opts.blockBuiltinBackgroundCompaction) {
      coord.log("blocked builtin background compaction summary request", {
        sessionID,
        model: key,
      })
      throw new Error("warming-policy: blocked built-in background compaction")
    }
    return
  }
  if (!state.pendingSummary) return
  const reason = state.formalCompactionReason
  const allow = forced || reason !== "manual" || coord.opts.reuseSummaryOnManualCompact
  if (!allow) return
  let info: any
  try {
    info = await getSessionInfo(ctx, sessionID)
  } catch {}
  const valid = await validateSummary(
    ctx,
    coord,
    state,
    key || modelKeyOf(info?.model),
    info?.agent,
    hookLastID,
  )
  if (!valid) return
  try {
    event.result = { summary: state.pendingSummary!.text }
    state.summaryInjectedForCompaction = true
    coord.log("injected precompacted summary into formal compaction", {
      sessionID,
      reason: reason ?? (forced ? "plugin-return" : "unknown"),
    })
  } catch (error) {
    coord.log("failed to inject precompacted summary", { sessionID, cause: String(error) })
  }
}
