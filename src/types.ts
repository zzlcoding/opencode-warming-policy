export type PendingSummary = {
  text: string
  createdAt: number
  baseLastMessageID?: string
  modelKey: string
  agent?: string
  contextTokens: number
  promptVersion: number
}

export type Options = {
  enabled: boolean
  models: string[]
  intervalMs: number
  durationMs: number
  requestTimeoutMs: number
  prompt: string
  retryRatio: number
  maxFailures: number
  cacheHitRatio: number
  maxMisses: number
  precompactEnabled: boolean
  precompactStartCycle: number
  precompactThresholdTokens: number
  precompactMaxOutputTokens: number
  precompactPrompt: string
  reuseSummaryOnManualCompact: boolean
  compactOnReturnAfterDuration: boolean
  persistSummary: boolean
  blockBuiltinWarming: boolean
  blockBuiltinBackgroundCompaction: boolean
  builtinWarmingPrompts: string[]
  logFile?: string
}

export type ActiveRequest = {
  id: number
  kind: "warming" | "summary"
  controller: AbortController
  timedOut: boolean
  cancelled: boolean
  cancelReason?: string
  done: boolean
  reject: (error: unknown) => void
}

export type SessionState = {
  sessionID: string
  ctx?: any
  activeRequest?: ActiveRequest
  requestSeq: number
  lastNormalAt?: number
  windowEndsAt?: number
  nextDueAt?: number | null
  timer?: ReturnType<typeof setTimeout> | null
  timerIsRetry: boolean
  busy: boolean
  deferred: boolean
  deferredIsRetry: boolean
  cycleCount: number
  generation: number
  inFlightWarming: boolean
  inFlightSummary: boolean
  ownKind?: "warming" | "summary"
  ownPrompt?: string
  consecutiveFailures: number
  consecutiveMisses: number
  stopped: boolean
  stopReason?: string
  pendingSummary?: PendingSummary
  formalCompactionActive: boolean
  formalCompactionReason?: "auto" | "manual"
  forceCompactRequestedAt?: number
  summaryInjectedForCompaction: boolean
  lastPromptTokens?: number
  modelKey?: string
  agent?: string
  loaded: boolean
  deleted: boolean
}

export type Coordinator = {
  refs: number
  opts: Options
  states: Map<string, SessionState>
  log: (message: string, data?: Record<string, unknown>) => void
}
