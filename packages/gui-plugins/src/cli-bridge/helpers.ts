import type { Cli } from "@opencode/schema/cli"

/** How long a panel call may take before it is reported as failed. */
export const RPC_TIMEOUT_MS = 3_000

/** Rejects when the call outlives `ms` or `outer` aborts, whether or not the call honours its signal. */
export function withTimeout<T>(
  call: (signal: AbortSignal) => Promise<T>,
  ms: number,
  what: string,
  outer?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()

  return new Promise<T>((resolve, reject) => {
    const stop = (error: Error) => {
      controller.abort()
      reject(error)
    }

    if (outer?.aborted) return stop(new Error("cancelled"))

    const onAbort = () => stop(new Error("cancelled"))
    const timer = setTimeout(() => stop(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms)

    outer?.addEventListener("abort", onAbort, { once: true })
    call(controller.signal)
      .then(resolve, reject)
      .finally(() => {
        clearTimeout(timer)
        outer?.removeEventListener("abort", onAbort)
      })
  })
}

/** The message of a thrown value, for a toast or an inline error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A relative time such as "2 h ago", in the interface's locale. */
export function ago(time: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(time) || time <= 0) return "—"

  const seconds = Math.round((time - now) / 1000)

  try {
    const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" })
    const units: [Intl.RelativeTimeFormatUnit, number][] = [
      ["day", 86_400],
      ["hour", 3_600],
      ["minute", 60],
    ]

    for (const [unit, size] of units) {
      if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit)
    }

    return format.format(0, "second")
  } catch {
    return new Date(time).toLocaleString()
  }
}

/** The last two segments of a path, so a long working directory fits a column. */
export function compactPath(cwd: string): string {
  const trimmed = cwd.replace(/\/+$/, "")

  if (!trimmed) return cwd || "/"

  const parts = trimmed.split("/").filter(Boolean)

  return parts.length <= 2 ? cwd : `…/${parts.slice(-2).join("/")}`
}

/** A conversation id cut to its first characters, the full one staying in the title. */
export function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 12)}…` : id
}

/** A reported cost as dollars, with enough decimals to see a cheap turn. */
export function formatCost(costUsd: number | undefined): string | undefined {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return undefined

  if (costUsd === 0) return "$0.00"
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`
  if (costUsd < 1) return `$${costUsd.toFixed(3)}`

  return `$${costUsd.toFixed(2)}`
}

/** The colors the app gives a settled turn's status. */
export function statusColor(status: Cli.LastStatus | undefined): string | undefined {
  if (status === "completed") return "var(--text-success-base, currentColor)"
  if (status === "error") return "var(--text-critical-base, currentColor)"
  if (status === "timeout") return "var(--text-warning-base, currentColor)"
  if (status === "cancelled") return "var(--text-weak, currentColor)"

  return undefined
}

/** The i18n key of a settled turn's status. */
export function statusKey(status: Cli.LastStatus): string {
  return `status.${status}`
}

/** A running turn's duration as "12s" or "3m 4s". */
export function elapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`

  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

/** The conversations matching every term of `query`, across the fields the table shows. */
export function filterRows(rows: readonly Cli.Conversation[], query: string): readonly Cli.Conversation[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)

  if (terms.length === 0) return rows

  return rows.filter((row) => {
    const haystack = [row.cli, row.model, row.cwd, row.conversationId, row.sessionID, row.title, row.lastStatus]
      .filter(Boolean)
      .join("\n")
      .toLowerCase()

    return terms.every((term) => haystack.includes(term))
  })
}
