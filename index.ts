import { Plugin } from "@opencode/plugin"
import { cancelActiveRequest } from "./src/active-request.ts"
import { attachEvents } from "./src/events.ts"
import {
  handleCompactionHook,
  handleGenerateHook,
  handleNormalContext,
  handlePromptHook,
} from "./src/hooks.ts"
import { createLogger } from "./src/logger.ts"
import { parseOptions } from "./src/options.ts"
import "./src/runtime.ts"
import { clearTimer } from "./src/scheduler.ts"
import { COORDINATOR_SYMBOL } from "./src/state.ts"
import type { Coordinator } from "./src/types.ts"

export default Plugin.define({
  id: "warming-policy",
  async setup(ctx) {
    const rawOptions = (ctx as any).options
    const preLogFile = rawOptions && typeof rawOptions === "object" ? rawOptions.logFile : undefined
    const earlyLog = createLogger(typeof preLogFile === "string" ? preLogFile : undefined)
    const parsed = parseOptions(rawOptions, earlyLog)
    const log = createLogger(parsed.logFile)
    const globalState = globalThis as any
    let coord: Coordinator = globalState[COORDINATOR_SYMBOL]
    if (!coord) {
      coord = { refs: 0, opts: parsed, states: new Map(), log }
      globalState[COORDINATOR_SYMBOL] = coord
    } else {
      coord.opts = parsed
      coord.log = log
    }
    coord.refs++
    const abort = new AbortController()
    if (parsed.enabled && parsed.models.length === 0) {
      log("no target models configured; plugin will not warm any session", { models: parsed.models })
    }
    log("plugin setup", {
      refs: coord.refs,
      enabled: parsed.enabled,
      models: parsed.models,
      intervalMs: parsed.intervalMs,
      durationMs: parsed.durationMs,
      requestTimeoutMs: parsed.requestTimeoutMs,
      blockBuiltinWarming: parsed.blockBuiltinWarming,
      blockBuiltinBackgroundCompaction: parsed.blockBuiltinBackgroundCompaction,
    })
    if (!parsed.enabled) {
      return () => {
        abort.abort()
        coord.refs = Math.max(0, coord.refs - 1)
        if (coord.refs === 0) {
          for (const state of coord.states.values()) {
            cancelActiveRequest(state, "plugin-disabled", coord.log)
            clearTimer(state)
          }
          coord.states.clear()
          delete globalState[COORDINATOR_SYMBOL]
        }
      }
    }

    const currentCoord = () => globalState[COORDINATOR_SYMBOL] ?? coord

    await ctx.session.hook("context", async (event: any) => {
      try {
        await handleNormalContext(ctx, currentCoord(), event)
      } catch (error) {
        log("context hook failed", { cause: String(error) })
      }
    })

    await ctx.session.hook("prompt", async (event: any) => {
      try {
        await handlePromptHook(ctx, currentCoord(), event)
      } catch (error) {
        log("prompt hook failed", { cause: String(error) })
      }
    })

    await ctx.session.hook("generate", async (event: any) => {
      let blocked: Error | undefined
      try {
        await handleGenerateHook(ctx, currentCoord(), event)
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("warming-policy: blocked")) {
          blocked = error
        } else {
          log("generate hook failed", { cause: String(error) })
        }
      }
      if (blocked) throw blocked
    })

    await ctx.session.hook("compaction", async (event: any) => {
      let blocked: Error | undefined
      try {
        await handleCompactionHook(ctx, currentCoord(), event)
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("warming-policy: blocked")) {
          blocked = error
        } else {
          log("compaction hook failed", { cause: String(error) })
        }
      }
      if (blocked) throw blocked
    })

    attachEvents(ctx, coord, abort)

    return () => {
      abort.abort()
      coord.refs = Math.max(0, coord.refs - 1)
      log("plugin cleanup", { refs: coord.refs })
      if (coord.refs === 0) {
        for (const state of coord.states.values()) {
          cancelActiveRequest(state, "plugin-cleanup", coord.log)
          clearTimer(state)
        }
        coord.states.clear()
        delete globalState[COORDINATOR_SYMBOL]
      }
    }
  },
})
