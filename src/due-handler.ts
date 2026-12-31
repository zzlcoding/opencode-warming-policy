import type { Coordinator, SessionState } from "./types.ts"

export type DueHandler = (ctx: any, coord: Coordinator, state: SessionState, isRetry: boolean) => Promise<void>

let handler: DueHandler | undefined

export function setDueHandler(next: DueHandler) {
  handler = next
}

export function runDueHandler(ctx: any, coord: Coordinator, state: SessionState, isRetry: boolean) {
  if (!handler) return
  return handler(ctx, coord, state, isRetry)
}
