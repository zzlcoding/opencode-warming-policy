import {
  beginActiveRequest,
  clearActiveRequest,
  generateWithRequest,
  isPluginActive,
} from "./active-request.ts"
import { SUMMARY_PROMPT_VERSION } from "./constants.ts"
import {
  contextLastMessage,
  estimateContextTokens,
  getTokens,
  subtractTokens,
} from "./messages.ts"
import { handleFailure, scheduleAt, stopForReason } from "./scheduler.ts"
import { persistState } from "./state.ts"
import type { Coordinator, SessionState } from "./types.ts"

export async function sendPrecompact(ctx: any, coord: Coordinator, state: SessionState, generation: number) {
  if (isPluginActive(state) || state.deleted) return
  const summaryPrompt = coord.opts.precompactPrompt
  const request = beginActiveRequest(state, "summary", summaryPrompt)
  coord.log("sending precompaction summary request", { sessionID: state.sessionID })
  try {
    if (!state.lastPromptTokens) {
      const estimated = await estimateContextTokens(ctx, state.sessionID)
      if (estimated) state.lastPromptTokens = estimated
    }
    const baseLastMessageID = await contextLastMessage(ctx, state.sessionID)
    const contextTokens = state.lastPromptTokens ?? 0
    if (request.cancelled || state.deleted || generation !== state.generation) return
    const result = await generateWithRequest(ctx, coord, state, request, summaryPrompt)
    request.done = true
    clearActiveRequest(state, request)
    if (request.cancelled) return
    if (request.timedOut) {
      throw new Error(`precompaction summary request timed out after ${coord.opts.requestTimeoutMs}ms`)
    }
    if (state.deleted || generation !== state.generation) return
    const text = typeof result === "string" ? result : result?.text
    if (typeof text !== "string" || !text.trim()) throw new Error("empty summary response")
    state.pendingSummary = {
      text: text.trim(),
      createdAt: Date.now(),
      baseLastMessageID,
      modelKey: state.modelKey ?? "",
      agent: state.agent,
      contextTokens,
      promptVersion: SUMMARY_PROMPT_VERSION,
    }
    state.consecutiveFailures = 0
    await persistState(ctx, coord, state)
    coord.log("precompaction summary saved", {
      sessionID: state.sessionID,
      contextTokens,
      summaryChars: state.pendingSummary.text.length,
    })
    scheduleAt(coord, ctx, state, Date.now() + coord.opts.intervalMs)
  } catch (error) {
    request.done = true
    clearActiveRequest(state, request)
    if (request.cancelled || state.deleted || generation !== state.generation) return
    const failure = request.timedOut
      ? new Error(`precompaction summary request timed out after ${coord.opts.requestTimeoutMs}ms`)
      : error
    await handleFailure(ctx, coord, state, generation, "precompact", failure)
  } finally {
    request.done = true
    clearActiveRequest(state, request)
  }
}

export async function sendWarming(ctx: any, coord: Coordinator, state: SessionState, generation: number) {
  if (isPluginActive(state) || state.deleted) return
  const prompt = coord.opts.prompt
  const request = beginActiveRequest(state, "warming", prompt)
  try {
    if (request.cancelled || state.deleted || generation !== state.generation) return
    const before = await getTokens(ctx, state.sessionID)
    if (request.cancelled || state.deleted || generation !== state.generation) return
    coord.log("sending warming request", { sessionID: state.sessionID })
    await generateWithRequest(ctx, coord, state, request, prompt)
    request.done = true
    clearActiveRequest(state, request)
    if (request.cancelled) return
    if (request.timedOut) throw new Error(`warming request timed out after ${coord.opts.requestTimeoutMs}ms`)
    if (state.deleted || generation !== state.generation) return
    state.consecutiveFailures = 0
    const after = await getTokens(ctx, state.sessionID)
    if (state.deleted || generation !== state.generation) return
    let hitRatio: number | undefined
    if (before && after) {
      const delta = subtractTokens(after, before)
      const totalPrompt = delta.input + delta.read + delta.write
      if (totalPrompt > 0) {
        hitRatio = delta.read / totalPrompt
        if (hitRatio >= coord.opts.cacheHitRatio) {
          state.consecutiveMisses = 0
        } else {
          state.consecutiveMisses++
        }
      }
      coord.log("warming request succeeded", {
        sessionID: state.sessionID,
        deltaInput: delta.input,
        cacheRead: delta.read,
        cacheWrite: delta.write,
        hitRatio: hitRatio === undefined ? null : Number(hitRatio.toFixed(4)),
        consecutiveMisses: state.consecutiveMisses,
      })
    } else {
      coord.log("warming request succeeded", { sessionID: state.sessionID, usage: "unavailable" })
    }
    if (state.consecutiveMisses >= coord.opts.maxMisses) {
      stopForReason(coord, state, "max-cache-misses", { misses: state.consecutiveMisses })
      return
    }
    scheduleAt(coord, ctx, state, Date.now() + coord.opts.intervalMs)
  } catch (error) {
    request.done = true
    clearActiveRequest(state, request)
    if (request.cancelled || state.deleted || generation !== state.generation) return
    const failure = request.timedOut
      ? new Error(`warming request timed out after ${coord.opts.requestTimeoutMs}ms`)
      : error
    await handleFailure(ctx, coord, state, generation, "warming", failure)
  } finally {
    request.done = true
    clearActiveRequest(state, request)
  }
}
