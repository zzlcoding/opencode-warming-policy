import { BUILTIN_KEEPALIVE_PROMPT } from "./constants.ts"
import type { Options } from "./types.ts"

const CONVERSATION_MESSAGE_TYPES = new Set(["user", "assistant", "synthetic", "skill", "shell", "location-switched"])

// 只保留会进入模型上下文的真实对话消息，忽略压缩记录（含 running）与会话簿记事件。
export function isConversationMessage(message: any): boolean {
  if (!message || typeof message !== "object") return false
  const kind = message.type ?? message.role
  if (typeof kind !== "string") return false
  return CONVERSATION_MESSAGE_TYPES.has(kind)
}

export function conversationLastMessageID(messages: any): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!isConversationMessage(message)) continue
    const id = message?.id
    if (typeof id === "string" && id) return id
  }
  return undefined
}

export function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

export function messageText(message: any): string {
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

export function lastUserText(messages: any): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    const role = message?.role ?? message?.type
    if (role === "user") return messageText(message).trim()
  }
  return ""
}

export function lastRequestMessageID(messages: any): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const id = messages[i]?.id
    if (typeof id === "string" && id) return id
  }
  return undefined
}

export function normalizePrompt(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

export function isKeepaliveLike(text: string, opts: Options): boolean {
  const normalized = normalizePrompt(text)
  if (!normalized) return false
  const candidates = [BUILTIN_KEEPALIVE_PROMPT, opts.prompt, ...opts.builtinWarmingPrompts].map(normalizePrompt)
  if (candidates.includes(normalized)) return true
  return /keep-alive/i.test(normalized) && /reply\s+with\s+exactly\s*:\s*ok/i.test(normalized)
}

export function subtractTokens(after: any, before: any) {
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

export function promptTokensOf(tokens: any): number {
  return (
    Number(tokens?.input ?? 0) + Number(tokens?.cache?.read ?? 0) + Number(tokens?.cache?.write ?? 0)
  )
}

export async function getSessionInfo(ctx: any, sessionID: string) {
  return await ctx.session.get({ sessionID })
}

export async function getTokens(ctx: any, sessionID: string) {
  try {
    return (await getSessionInfo(ctx, sessionID))?.tokens
  } catch {
    return undefined
  }
}

export async function contextLastMessage(ctx: any, sessionID: string): Promise<string | undefined> {
  try {
    const messages = await ctx.session.context({ sessionID })
    return conversationLastMessageID(messages)
  } catch {}
  return undefined
}

export async function estimateContextTokens(ctx: any, sessionID: string): Promise<number | undefined> {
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
