import type { Cli } from "@opencode/schema/cli"

/** Running cli-bridge runs launched by `sessionID`; the composer strip shows these and nothing else. */
export function runningCliRuns(runs: readonly Cli.RunSnapshot[], sessionID: string): Cli.RunSnapshot[] {
  return runs.filter((run) => run.state === "running" && run.originSessionID === sessionID)
}
