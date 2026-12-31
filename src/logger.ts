import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

export function formatLocalTime(date: Date): string {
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

export function createLogger(file?: string) {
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
