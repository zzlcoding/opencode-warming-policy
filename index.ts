import { Plugin } from "@opencode/plugin"
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

const SUMMARY_PROMPT_VERSION = 1
const MAX_TIMER_MS = 2_000_000_000
const DEFAULT_KEEPALIVE_PROMPT = "Do not perform any work. Use no tools. Reply with exactly: OK"
const BUILTIN_KEEPALIVE_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"
const DEFAULT_TARGET_MODELS: string[] = []

const DEFAULT_PRECOMPACT_PROMPT = [
  "You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.",
  "",
  "Summarize only what the user and the assistant said and did. Leave out instructions and setup the assistant was given rather than told by the user: repository conventions, instruction files such as AGENTS.md, and environment details like this session's ID. The next agent receives current versions of all of these separately.",
  "",
  "You MUST use this format for your response (you may omit sections that aren't applicable). Do not include the <template> tags in your response.",
  "<template>",
  "## Objective",
  "- [one or two brief sentences describing what the user is trying to accomplish]",
  "",
  "## Requirements",
  "- [constraints, preferences, requirements, and scope boundaries stated by the user, or \"(none)\"]",
  "",
  "## Decisions",
  "- [decisions already made and why, or \"(none)\"]",
  "",
  "## Work State",
  "Break the objective into smaller goals and report which are completed, which are being worked on, and which are blocked.",
  "### Completed",
  "- [goals that have been completed; otherwise \"(none)\"]",
  "",
  "### Active",
  "- [goals currently being worked on; otherwise \"(none)\"]",
  "",
  "### Blocked",
  "- [anything blocking progress, and why; otherwise \"(none)\"]",
  "",
  "## Next Move",
  "1. [ordered list of next actions, or \"(none)\"]",
  "",
  "## Relevant Files",
  "List the files and directories, other than the current working directory, that another agent would need to open to continue this work. Include at most 15, most important first. Do not list every file that was read or changed. Include paths outside the current working directory when relevant. If none, write \"(none)\".",
  "- `[file or directory path]`: [brief reason it matters]",
  "",
  "## Important Context",
  "- [facts the next agent cannot continue without and cannot easily find on its own; or \"(none)\"]",
  "</template>",
  "",
  "Rules:",
  "- Keep each section concise. Use terse, single-line bullets, not prose paragraphs or nested lists.",
  "- Prefer short references over detailed restatement. It is fine to leave out information the next agent can recover from the code or the files listed above.",
  "- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers.",
  "- Carry forward only user questions or requests that remain unanswered or require further action. Do not repeat ones that newer history has answered or resolved. Preserve exact wording when carrying one forward.",
  "- Preserve consequential workflow state, including whether changes are uncommitted, committed, pushed, under review, or merged.",
  "- Do not mention the summary process or that context was compacted.",
  "",
  "Do not continue the task or call tools.",
  "Return only the structured summary in the requested format. Do not include a preamble, explanation, or other commentary.",
].join("\n")

type PendingSummary = {
  text: string
  createdAt: number
  baseLastMessageID?: string
  modelKey: string
  agent?: string
  contextTokens: number
  promptVersion: number
}

type Options = {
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

type ActiveRequest = {
  id: number
  kind: "warming" | "summary"
  controller: AbortController
  timedOut: boolean
  cancelled: boolean
  cancelReason?: string
  done: boolean
  reject: (error: unknown) => void
}

type SessionState = {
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

type Coordinator = {
  refs: number
  opts: Options
  states: Map<string, SessionState>
  log: (message: string, data?: Record<string, unknown>) => void
}

const COORDINATOR_SYMBOL = Symbol.for("opencode.warming-policy.coordinator")

function formatLocalTime(date: Date): string {
  const pad = (value: number, length = 2) => String(value).padStart(length, "0")
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? "+" : "-"
  const absolute = Math.abs(offsetMinutes)
  const offset = `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offset}`
  )
}

function createLogger(file?: string) {
  if (!file) return () => {}
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch {}
  return (message: string, data?: Record<string, unknown>) => {
    const line = `${formatLocalTime(new Date())} ${message}${data ? " " + JSON.stringify(data) : ""}\n`
    try {
      appendFileSync(file, line)
    } catch {}
  }
}

function parseDuration(value: unknown, fallbackMs: number): number {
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

function parseOptions(raw: any, log: (message: string, data?: Record<string, unknown>) => void): Options {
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

function modelKeyOf(model: any): string {
  if (!model || typeof model !== "object") return ""
  const providerID = model.providerID ?? model.provider
  const id = model.id ?? model.modelID ?? model.model
  return providerID && id ? `${providerID}/${id}` : ""
}

function matchesPattern(key: string, pattern: string): boolean {
  if (!key || !pattern) return false
  if (pattern === "*") return true
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  try {
    return new RegExp(`^${escaped}$`).test(key)
  } catch {
    return key === pattern
  }
}

function matchesModel(opts: Options, key: string): boolean {
  return !!key && opts.models.some((pattern) => matchesPattern(key, pattern))
}

function getState(coord: Coordinator, sessionID: string): SessionState {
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

function storageKey(sessionID: string) {
  return `warming-policy/session/${sessionID}`
}

function isPluginActive(state: SessionState) {
  return !!state.activeRequest || state.inFlightWarming || state.inFlightSummary
}

function clearTimer(state: SessionState) {
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = null
  }
}

const CONVERSATION_MESSAGE_TYPES = new Set(["user", "assistant", "synthetic", "skill", "shell", "location-switched"])

// 只保留会进入模型上下文的真实对话消息，忽略压缩记录（含 running）与会话簿记事件。
function isConversationMessage(message: any): boolean {
  if (!message || typeof message !== "object") return false
  const kind = message.type ?? message.role
  if (typeof kind !== "string") return false
  return CONVERSATION_MESSAGE_TYPES.has(kind)
}

function conversationLastMessageID(messages: any): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!isConversationMessage(message)) continue
    const id = message?.id
    if (typeof id === "string" && id) return id
  }
  return undefined
}

function clearActiveRequest(state: SessionState, request: ActiveRequest) {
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

function cancelActiveRequest(state: SessionState, reason: string, log?: Coordinator["log"]) {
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

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function messageText(message: any): string {
  if (!message) return ""
  if (typeof message.text === "string") return message.text
  if (typeof message.content === "string") return message.content
  if (Array.isArray(message.content)) {
    return message.content
      .map((part: any) => {
        if (!part) return ""
        if (typeof part === "string") return part
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
          return typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : ""
        }
        return ""
      })
      .join("")
  }
  return ""
}

function lastUserText(messages: any): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    const role = message?.role ?? message?.type
    if (role === "user") return messageText(message).trim()
  }
  return ""
}

function lastRequestMessageID(messages: any): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = messages[i]?.id
    if (typeof id === "string" && id) return id
  }
  return undefined
}

function normalizePrompt(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

function isKeepaliveLike(text: string, opts: Options): boolean {
  const normalized = normalizePrompt(text)
  if (!normalized) return false
  const candidates = [BUILTIN_KEEPALIVE_PROMPT, opts.prompt, ...opts.builtinWarmingPrompts].map(normalizePrompt)
  if (candidates.includes(normalized)) return true
  return /keep-alive/i.test(normalized) && /reply\s+with\s+exactly\s*:\s*ok/i.test(normalized)
}

function subtractTokens(after: any, before: any) {
  const pick = (tokens: any) => ({
    input: Number(tokens?.input ?? 0),
    output: Number(tokens?.output ?? 0),
    reasoning: Number(tokens?.reasoning ?? 0),
    read: Number(tokens?.cache?.read ?? 0),
    write: Number(tokens?.cache?.write ?? 0),
  })
  const a = pick(after)
  const b = pick(before)
  return {
    input: Math.max(0, a.input - b.input),
    output: Math.max(0, a.output - b.output),
    reasoning: Math.max(0, a.reasoning - b.reasoning),
    read: Math.max(0, a.read - b.read),
    write: Math.max(0, a.write - b.write),
  }
}

function promptTokensOf(tokens: any): number {
  return (
    Number(tokens?.input ?? 0) + Number(tokens?.cache?.read ?? 0) + Number(tokens?.cache?.write ?? 0)
  )
}

async function getSessionInfo(ctx: any, sessionID: string) {
  return await ctx.session.get({ sessionID })
}

async function getTokens(ctx: any, sessionID: string) {
  try {
    return (await getSessionInfo(ctx, sessionID))?.tokens
  } catch {
    return undefined
  }
}

async function contextLastMessage(ctx: any, sessionID: string): Promise<string | undefined> {
  try {
    const messages = await ctx.session.context({ sessionID })
    return conversationLastMessageID(messages)
  } catch {}
  return undefined
}

async function estimateContextTokens(ctx: any, sessionID: string): Promise<number | undefined> {
  try {
    const messages = await ctx.session.context({ sessionID })
    if (!Array.isArray(messages) || messages.length === 0) return undefined
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message?.type === "assistant" && message.tokens) {
        const total = promptTokensOf(message.tokens)
        if (total > 0) return total
      }
    }
    let chars = 0
    for (const message of messages) {
      if (typeof message?.text === "string") chars += message.text.length
      if (Array.isArray(message?.content)) {
        for (const part of message.content) {
          if (typeof part?.text === "string") chars += part.text.length
        }
      }
    }
    return chars > 0 ? Math.ceil(chars / 4) : undefined
  } catch {
    return undefined
  }
}

async function loadPersisted(ctx: any, coord: Coordinator, state: SessionState) {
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

async function persistState(ctx: any, coord: Coordinator, state: SessionState) {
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

async function clearSummary(ctx: any, coord: Coordinator, state: SessionState, reason: string) {
  if (!state.pendingSummary && !state.summaryInjectedForCompaction) return
  state.pendingSummary = undefined
  state.summaryInjectedForCompaction = false
  coord.log("cleared precompaction summary", { sessionID: state.sessionID, reason })
  await persistState(ctx, coord, state)
}

async function validateSummary(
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

function scheduleAt(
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
      void fireDue(ctx, coord, state, state.timerIsRetry)
    }, delay)
  }
  state.timer?.unref?.()
}

function stopForReason(coord: Coordinator, state: SessionState, reason: string, extra?: Record<string, unknown>) {
  clearTimer(state)
  cancelActiveRequest(state, reason, coord.log)
  state.stopped = true
  state.stopReason = reason
  state.nextDueAt = null
  state.deferred = false
  state.deferredIsRetry = false
  coord.log("stopped warming for current idle window", { sessionID: state.sessionID, reason, ...extra })
}

async function handleFailure(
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

function beginActiveRequest(state: SessionState, kind: "warming" | "summary", prompt: string): ActiveRequest {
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

async function generateWithRequest(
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

async function sendPrecompact(ctx: any, coord: Coordinator, state: SessionState, generation: number) {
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
    if (request.timedOut) throw new Error(`precompaction summary request timed out after ${coord.opts.requestTimeoutMs}ms`)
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

async function sendWarming(ctx: any, coord: Coordinator, state: SessionState, generation: number) {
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

async function fireDue(ctx: any, coord: Coordinator, state: SessionState, isRetry = false) {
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
    const valid = await validateSummary(ctx, coord, state, key, info?.agent)
    if (generation !== state.generation) return
    if (!valid) {
      // validateSummary 已经清理了失效摘要
    }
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

async function maybeRunDeferred(ctx: any, coord: Coordinator, state: SessionState) {
  if (!state.deferred || state.busy || state.stopped || state.deleted) return
  const retry = state.deferredIsRetry
  state.deferred = false
  state.deferredIsRetry = false
  await fireDue(state.ctx ?? ctx, coord, state, retry)
}

async function handleNormalContext(ctx: any, coord: Coordinator, event: any) {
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

async function handlePromptHook(ctx: any, coord: Coordinator, event: any) {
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

async function handleGenerateHook(ctx: any, coord: Coordinator, event: any) {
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

async function handleCompactionHook(ctx: any, coord: Coordinator, event: any) {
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

async function handleEvent(ctx: any, coord: Coordinator, event: any) {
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

function attachEvents(ctx: any, coord: Coordinator, abort: AbortController) {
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
