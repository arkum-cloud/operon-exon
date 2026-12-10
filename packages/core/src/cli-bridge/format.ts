import { Cli } from "@opencode/schema/cli"
import type { TurnResult } from "./types.js"

function fmtK(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

export function turnHeader(
  cli: string,
  state: string,
  durationMs: number,
  exitCode: number | null,
  usage?: Record<string, number>,
  costUsd?: number,
): string {
  const parts: string[] = [`${cli} · ${state} · ${seconds(durationMs)}`]
  if (exitCode !== null) parts.push(`exit ${exitCode}`)
  if (usage !== undefined) {
    const inp = usage["input_tokens"]
    const out = usage["output_tokens"]
    if (typeof inp === "number" && typeof out === "number") {
      parts.push(`${fmtK(inp + out)} tokens (${fmtK(inp)} in / ${fmtK(out)} out)`)
    } else {
      const total = Object.values(usage)
        .filter((v) => v > 0)
        .reduce((a, b) => a + b, 0)
      if (total > 0) parts.push(`${fmtK(total)} tokens`)
    }
  }
  if (costUsd !== undefined) parts.push(`$${costUsd.toFixed(4)}`)
  return parts.join(" · ")
}

export function formatResult(result: TurnResult): string {
  const header = turnHeader(result.cli, result.status, result.durationMs, result.exitCode, result.usage, result.costUsd)
  const meta: string[] = [`runId: ${result.runId}`]
  if (result.conversationId !== undefined) meta.push(`conversation: ${result.conversationId}`)
  meta.push(`answer ${result.text.length} chars`)
  const lines: string[] = [header, meta.join(" · "), "", result.text]
  if (result.error !== undefined) lines.push("", `error: ${result.error}`)
  if (result.notes !== undefined && result.notes.length > 0) lines.push("", `notes: ${result.notes.join("; ")}`)
  return lines.join("\n")
}

/** The answer a `wait: false` start returns at once, before the turn settles. */
export function formatRunning(input: { cli: string; runId: string; conversationId?: string }): string {
  const meta: string[] = [`runId: ${input.runId}`]
  if (input.conversationId !== undefined) meta.push(`conversation: ${input.conversationId}`)
  meta.push("poll with cli_status")
  return [`${input.cli} · running`, meta.join(" · ")].join("\n")
}

export function formatStatus(snapshot: Cli.RunSnapshot): string {
  const header = turnHeader(
    snapshot.cli,
    snapshot.state,
    snapshot.durationMs,
    snapshot.exitCode,
    snapshot.usage,
    snapshot.costUsd,
  )
  const meta: string[] = [`runId: ${snapshot.runId}`]
  if (snapshot.conversationId !== undefined) meta.push(`conversation: ${snapshot.conversationId}`)
  meta.push(`answer ${snapshot.answerChars} chars`)
  meta.push(`${snapshot.eventCount} events`)
  const lines: string[] = [header, meta.join(" · ")]
  if (snapshot.textTail.length > 0) {
    const tail = snapshot.textTail.length > 2000 ? snapshot.textTail.slice(-2000) : snapshot.textTail
    lines.push("", "--- tail ---", tail)
  }
  if (snapshot.stderrTail.length > 0) lines.push("", `stderr: ${snapshot.stderrTail}`)
  if (snapshot.error !== undefined) lines.push("", `error: ${snapshot.error}`)
  if (snapshot.notes !== undefined && snapshot.notes.length > 0) lines.push("", `notes: ${snapshot.notes.join("; ")}`)
  return lines.join("\n")
}
