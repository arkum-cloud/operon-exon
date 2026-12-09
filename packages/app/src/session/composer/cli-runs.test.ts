import { describe, expect, test } from "bun:test"
import type { Cli } from "@opencode/schema/cli"
import { runningCliRuns } from "./cli-runs"

function makeRun(overrides: Partial<Cli.RunSnapshot> = {}): Cli.RunSnapshot {
  return {
    runId: "run_1",
    cli: "claude",
    state: "running",
    textTail: "",
    answerChars: 0,
    exitCode: null,
    startedAt: 0,
    durationMs: 0,
    eventCount: 0,
    stderrTail: "",
    ...overrides,
  }
}

describe("runningCliRuns", () => {
  test("keeps only running runs whose originSessionID matches", () => {
    const runs = [
      makeRun({ runId: "run_1", state: "running", originSessionID: "ses_a" }),
      makeRun({ runId: "run_2", state: "running", originSessionID: "ses_a" }),
    ]

    expect(runningCliRuns(runs, "ses_a").map((r) => r.runId)).toEqual(["run_1", "run_2"])
  })

  test("drops finished runs even when originSessionID matches", () => {
    const runs = [
      makeRun({ runId: "run_1", state: "completed", originSessionID: "ses_a" }),
      makeRun({ runId: "run_2", state: "error", originSessionID: "ses_a" }),
      makeRun({ runId: "run_3", state: "running", originSessionID: "ses_a" }),
    ]

    expect(runningCliRuns(runs, "ses_a").map((r) => r.runId)).toEqual(["run_3"])
  })

  test("drops runs belonging to a different session", () => {
    const runs = [
      makeRun({ runId: "run_1", state: "running", originSessionID: "ses_b" }),
      makeRun({ runId: "run_2", state: "running", originSessionID: "ses_a" }),
    ]

    expect(runningCliRuns(runs, "ses_a").map((r) => r.runId)).toEqual(["run_2"])
  })

  test("drops runs with no originSessionID", () => {
    const runs = [
      makeRun({ runId: "run_1", state: "running" }),
      makeRun({ runId: "run_2", state: "running", originSessionID: "ses_a" }),
    ]

    expect(runningCliRuns(runs, "ses_a").map((r) => r.runId)).toEqual(["run_2"])
  })

  test("returns empty array when no runs match", () => {
    expect(runningCliRuns([], "ses_a")).toEqual([])
  })
})
