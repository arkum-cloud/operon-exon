import type { CliName, TurnResult } from "./types.js"

// A mirrored turn lives in its own OpenCode session, one session per CLI
// conversation: the title is the first prompt, then each turn appends the ask
// as a synthetic message, the answer as a streamed assistant turn (plugged in
// by the plugin, not here), and the footer as a second synthetic message.

const TITLE_MAX = 60

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

export function mirrorTitle(cli: CliName, prompt: string): string {
  const flat = flatten(prompt)
  const head = flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat
  return head.length > 0 ? `${cli} · ${head}` : `${cli} · turn`
}

export function turnOpenText(cli: CliName, prompt: string, cwd: string, model?: string): string {
  const who = model === undefined ? cli : `${cli} (${model})`
  return [`**${who}** in \`${cwd}\``, "", prompt].join("\n")
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

/** Returns the italicised footer line only (status, exit, usage, cost, conversation, error). */
export function turnFooter(result: TurnResult): string {
  const footer: string[] = [`_${result.status} in ${seconds(result.durationMs)}`]
  if (result.exitCode !== null) footer[0] += `, exit ${result.exitCode}`
  if (result.usage !== undefined) {
    const parts = Object.entries(result.usage)
      .filter(([, v]) => typeof v === "number" && v !== 0)
      .map(([k, v]) => `${k} ${v}`)
    if (parts.length > 0) footer.push(`usage: ${parts.join(", ")}`)
  }
  if (result.costUsd !== undefined) footer.push(`cost: $${result.costUsd.toFixed(4)}`)
  if (result.conversationId !== undefined) footer.push(`conversation: ${result.conversationId}`)
  if (result.error !== undefined) footer.push(`error: ${result.error}`)
  footer[footer.length - 1] += "_"
  return footer.join(" · ")
}
