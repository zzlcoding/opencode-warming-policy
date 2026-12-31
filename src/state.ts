import { contextLastMessage } from "./messages.ts"
import type { Coordinator, PendingSummary, SessionState } from "./types.ts"

export const COORDINATOR_SYMBOL = Symbol.for("opencode.warming-policy.coordinator")

export function getState(coord: Coordinator, sessionID: string): SessionState {
  let state = coord.states.get(sessionID)
  if (!state) {
    state = {
      sessionID,
      requestSeq: 0,
      busy: false,
      deferred: false,
      deferredIsRetry: false,
      cycleCount: 0,
      timerIsRetry: false,
      generation: 0,
      inFlightWarming: false,
      inFlightSummary: false,
      consecutiveFailures: 0,
      consecutiveMisses: 0,
      stopped: false,
      formalCompactionActive: false,
      summaryInjectedForCompaction: false,
      loaded: false,
      deleted: false,
    }
    coord.states.set(sessionID, state)
  }
  return state
}

export function storageKey(sessionID: string) {
  return `warming-policy/session/${sessionID}`
}

export async function loadPersisted(ctx: any, coord: Coordinator, state: SessionState) {
  if (state.loaded) return
  state.loaded = true
  if (!coord.opts.persistSummary) return
  try {
    const record = await ctx.storage.get(storageKey(state.sessionID))
    if (!record || typeof record !== "object" || Array.isArray(record)) return
    const rec: any = record
    if (typeof rec.lastNormalAt === "number") state.lastNormalAt = rec.lastNormalAt
    if (typeof rec.windowEndsAt === "number") state.windowEndsAt = rec.windowEndsAt
    if (rec.summary && typeof rec.summary === "object" && typeof rec.summary.text === "string") {
      state.pendingSummary = rec.summary as PendingSummary
    }
    if (typeof rec.modelKey === "string") state.modelKey = rec.modelKey
    if (typeof rec.agent === "string") state.agent = rec.agent
  } catch (error) {
    coord.log("failed to load persisted state", { sessionID: state.sessionID, cause: String(error) })
  }
}

export async function persistState(ctx: any, coord: Coordinator, state: SessionState) {
  if (!coord.opts.persistSummary || state.deleted) return
  const record = {
    summary: state.pendingSummary ?? null,
    lastNormalAt: state.lastNormalAt ?? null,
    windowEndsAt: state.windowEndsAt ?? null,
    lastMessageID: state.pendingSummary?.baseLastMessageID ?? null,
    modelKey: state.pendingSummary?.modelKey ?? state.modelKey ?? null,
    agent: state.pendingSummary?.agent ?? state.agent ?? null,
    updatedAt: Date.now(),
  }
  try {
    if (record.summary || record.lastNormalAt) {
      await ctx.storage.set(storageKey(state.sessionID), record)
    }
  } catch (error) {
    coord.log("failed to persist state", { sessionID: state.sessionID, cause: String(error) })
  }
}

export async function clearSummary(ctx: any, coord: Coordinator, state: SessionState, reason: string) {
  if (!state.pendingSummary && !state.summaryInjectedForCompaction) return
  state.pendingSummary = undefined
  state.summaryInjectedForCompaction = false
  coord.log("cleared precompaction summary", { sessionID: state.sessionID, reason })
  await persistState(ctx, coord, state)
}

export async function validateSummary(
  ctx: any,
  coord: Coordinator,
  state: SessionState,
  modelKey: string,
  agent?: string,
  currentLastOverride?: string,
): Promise<boolean> {
  const summary = state.pendingSummary
  if (!summary) return false
  if (modelKey && summary.modelKey && summary.modelKey !== modelKey) {
    await clearSummary(ctx, coord, state, "model-mismatch")
    return false
  }
  if (agent && summary.agent && summary.agent !== agent) {
    await clearSummary(ctx, coord, state, "agent-mismatch")
    return false
  }
  const currentLast = currentLastOverride ?? (await contextLastMessage(ctx, state.sessionID))
  if (summary.baseLastMessageID && currentLast && summary.baseLastMessageID !== currentLast) {
    await clearSummary(ctx, coord, state, "history-changed")
    return false
  }
  return true
}
