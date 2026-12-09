import type { TurnStatus } from "./types.js"

export interface NoticeInput {
  runId: string
  cli: string
  status: TurnStatus
  durationMs: number
  answerChars: number
  costUsd?: number
  conversationId?: string
  error?: string
}

const PREFIX = "cli-bridge"
const SEPARATOR = " · "
const ERROR_MAX_CHARS = 200
const NOTICE_MAX_CHARS = 500

const STATUS_LABELS: Record<TurnStatus, string> = {
  completed: "terminé",
  error: "échec",
  timeout: "délai dépassé",
  killed: "interrompu",
}

function formatInt(value: number): string {
  return Math.trunc(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, " ")
}

function collapseNewlines(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim()
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return text.slice(0, maxChars)
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "?"
  if (ms < 1000) return "< 1 s"
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 60) return `${formatInt(totalSeconds)} s`
  const minutes = Math.floor(totalSeconds / 60)
  const secs = totalSeconds % 60
  return `${formatInt(minutes)} min ${String(secs).padStart(2, "0")} s`
}

export function formatCost(usd: number | undefined): string | undefined {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return undefined
  const decimals = usd > 0 && usd < 0.01 ? 3 : 2
  return `$${usd.toFixed(decimals)}`
}

export function buildNotice(n: NoticeInput): string {
  const cliRaw = typeof n.cli === "string" ? collapseNewlines(n.cli) : ""
  const cli = cliRaw.length > 0 ? cliRaw : "cli"
  const statusLabel = STATUS_LABELS[n.status] ?? STATUS_LABELS.completed
  const duration = formatDuration(n.durationMs)
  const cost = formatCost(n.costUsd)
  const convRaw = typeof n.conversationId === "string" ? collapseNewlines(n.conversationId) : ""
  const chars = Number.isFinite(n.answerChars) ? Math.floor(n.answerChars) : 0

  const facts: string[] = []

  if (n.status === "error") {
    facts.push(duration)
    const errRaw = typeof n.error === "string" ? collapseNewlines(n.error) : ""
    facts.push(errRaw.length > 0 ? `raison : ${clipText(errRaw, ERROR_MAX_CHARS)}` : "raison inconnue")
  } else {
    facts.push(n.status === "timeout" ? `après ${duration}` : duration)
    if (chars > 0) facts.push(`${formatInt(chars)} car.`)
  }

  if (cost !== undefined) facts.push(cost)
  if (convRaw.length > 0) facts.push(`conversation ${convRaw}`)

  return clipText([PREFIX, cli, statusLabel, ...facts].join(SEPARATOR), NOTICE_MAX_CHARS)
}

// A killed run was aborted by the caller, which already knows, so the notice would only be a spurious wake.
export function shouldNotify(status: TurnStatus): boolean {
  return status !== "killed"
}

export function createDeduper(max: number): { mark(runId: string): boolean } {
  const seen = new Set<string>()
  return {
    mark(runId: string): boolean {
      if (seen.has(runId)) return false
      seen.add(runId)
      if (seen.size > max) {
        const oldest = seen.values().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      return true
    },
  }
}
