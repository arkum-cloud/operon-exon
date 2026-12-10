import type { Cli } from "@opencode/schema/cli"

/** Running cli-bridge runs launched by `sessionID`; the composer strip shows these and nothing else. */
export function runningCliRuns(runs: readonly Cli.RunSnapshot[], sessionID: string): Cli.RunSnapshot[] {
  return runs.filter((run) => run.state === "running" && run.originSessionID === sessionID)
}

/** The runs the popover lists: every running run launched by `sessionID`, oldest first. */
export function composerCliRuns(runs: readonly Cli.RunSnapshot[], sessionID: string): Cli.RunSnapshot[] {
  return runningCliRuns(runs, sessionID).toSorted((a, b) => a.startedAt - b.startedAt)
}

/** Pill summary: the first cli, the number of extra runs, and the oldest run's start. */
export function cliRunSummary(
  runs: readonly Cli.RunSnapshot[],
): { cli: string; extra: number; startedAt: number } | undefined {
  const [first] = runs

  if (!first) return undefined

  return { cli: first.cli, extra: runs.length - 1, startedAt: first.startedAt }
}

/** What a row shows as its name: the title the run gave its mirror, else the mirror session's title, else the cli name. */
export function cliRunName(run: Cli.RunSnapshot, title: (sessionID: string) => string | undefined): string {
  if (run.mirrorTitle !== undefined) return run.mirrorTitle

  if (run.mirrorSessionID !== undefined) {
    const t = title(run.mirrorSessionID)

    if (t !== undefined) return t
  }

  return run.cli
}

/** Last non-empty line of a running run's answer, whitespace-collapsed, capped at 200 chars. `undefined` when not running or no output yet. */
export function cliRunTail(run: Cli.RunSnapshot): string | undefined {
  if (run.state !== "running") return undefined
  const lines = run.textTail.split(/\r?\n/)

  for (let i = lines.length - 1; i >= 0; i--) {
    const collapsed = lines[i].replace(/\s+/g, " ").trim()

    if (collapsed.length === 0) continue

    if (collapsed.length <= 200) return collapsed

    return "…" + collapsed.slice(collapsed.length - 199)
  }

  return undefined
}
