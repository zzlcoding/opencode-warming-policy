import { DEFAULT_KEEPALIVE_PROMPT, DEFAULT_PRECOMPACT_PROMPT, DEFAULT_TARGET_MODELS } from "./constants.ts"
import type { Options } from "./types.ts"

export function parseDuration(value: unknown, fallbackMs: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  if (typeof value !== "string") return fallbackMs
  const input = value.trim().toLowerCase()
  if (!input) return fallbackMs
  const match = input.match(/^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/)
  if (!match) return fallbackMs
  const amount = Number(match[1])
  const unit = match[2]
  let mult = 60_000
  if (unit.startsWith("ms") || unit.startsWith("millisecond")) mult = 1
  else if (unit === "s" || unit.startsWith("sec")) mult = 1_000
  else if (unit === "m" || unit.startsWith("min")) mult = 60_000
  else if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour")) mult = 3_600_000
  else if (unit === "d" || unit.startsWith("day")) mult = 86_400_000
  const result = Math.round(amount * mult)
  return Number.isFinite(result) && result > 0 ? result : fallbackMs
}

export function parseOptions(
  raw: any,
  log: (message: string, data?: Record<string, unknown>) => void,
): Options {
  const input = raw && typeof raw === "object" ? raw : {}
  const intervalMs = parseDuration(input.interval, 20 * 60_000)
  const requestTimeoutMs = parseDuration(input.requestTimeout, 2 * 60_000)
  let durationMs = parseDuration(input.duration, 2 * 60 * 60_000)
  if (durationMs <= intervalMs) {
    log("invalid duration <= interval, falling back to 2 hours", { intervalMs, durationMs })
    durationMs = 2 * 60 * 60_000
  }
  const retryRatio =
    typeof input.retryRatio === "number" && Number.isFinite(input.retryRatio) && input.retryRatio > 0 && input.retryRatio < 1
      ? input.retryRatio
      : 0.5
  const maxFailures =
    typeof input.maxFailures === "number" && Number.isInteger(input.maxFailures) && input.maxFailures >= 1
      ? input.maxFailures
      : 2
  const cacheHitRatio =
    typeof input.cacheHitRatio === "number" &&
    Number.isFinite(input.cacheHitRatio) &&
    input.cacheHitRatio >= 0 &&
    input.cacheHitRatio <= 1
      ? input.cacheHitRatio
      : 0.5
  const maxMisses =
    typeof input.maxMisses === "number" && Number.isInteger(input.maxMisses) && input.maxMisses >= 1
      ? input.maxMisses
      : 2
  const precompactStartCycle =
    typeof input.precompactStartCycle === "number" &&
    Number.isInteger(input.precompactStartCycle) &&
    input.precompactStartCycle >= 1
      ? input.precompactStartCycle
      : 2
  const precompactThresholdTokens =
    typeof input.precompactThresholdTokens === "number" &&
    Number.isFinite(input.precompactThresholdTokens) &&
    input.precompactThresholdTokens > 0
      ? Math.round(input.precompactThresholdTokens)
      : 100_000
  const precompactMaxOutputTokens =
    typeof input.precompactMaxOutputTokens === "number" &&
    Number.isInteger(input.precompactMaxOutputTokens) &&
    input.precompactMaxOutputTokens >= 0
      ? input.precompactMaxOutputTokens
      : 0
  const models =
    Array.isArray(input.models) && input.models.length > 0
      ? input.models.filter((x: unknown) => typeof x === "string" && x.trim()).map((x: string) => x.trim())
      : DEFAULT_TARGET_MODELS
  const builtinWarmingPrompts = Array.isArray(input.builtinWarmingPrompts)
    ? input.builtinWarmingPrompts.filter((x: unknown) => typeof x === "string" && x.trim())
    : []
  return {
    enabled: input.enabled !== false,
    models,
    intervalMs,
    durationMs,
    requestTimeoutMs,
    prompt:
      typeof input.prompt === "string" && input.prompt.trim() ? input.prompt : DEFAULT_KEEPALIVE_PROMPT,
    retryRatio,
    maxFailures,
    cacheHitRatio,
    maxMisses,
    precompactEnabled: input.precompactEnabled !== false,
    precompactStartCycle,
    precompactThresholdTokens,
    precompactMaxOutputTokens,
    precompactPrompt:
      typeof input.precompactPrompt === "string" && input.precompactPrompt.trim()
        ? input.precompactPrompt
        : DEFAULT_PRECOMPACT_PROMPT,
    reuseSummaryOnManualCompact: input.reuseSummaryOnManualCompact !== false,
    compactOnReturnAfterDuration: input.compactOnReturnAfterDuration !== false,
    persistSummary: input.persistSummary !== false,
    blockBuiltinWarming: input.blockBuiltinWarming !== false,
    blockBuiltinBackgroundCompaction: input.blockBuiltinBackgroundCompaction !== false,
    builtinWarmingPrompts,
    logFile: typeof input.logFile === "string" && input.logFile.trim() ? input.logFile.trim() : undefined,
  }
}

export function modelKeyOf(model: any): string {
  if (!model || typeof model !== "object") return ""
  const providerID = model.providerID ?? model.provider
  const id = model.id ?? model.modelID ?? model.model
  return providerID && id ? `${providerID}/${id}` : ""
}

export function matchesPattern(key: string, pattern: string): boolean {
  if (!key || !pattern) return false
  if (pattern === "*") return true
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  try {
    return new RegExp(`^${escaped}$`).test(key)
  } catch {
    return key === pattern
  }
}

export function matchesModel(opts: Options, key: string): boolean {
  return !!key && opts.models.some((pattern) => matchesPattern(key, pattern))
}
