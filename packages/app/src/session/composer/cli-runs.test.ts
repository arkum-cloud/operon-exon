import { describe, expect, test } from "bun:test"
import type { Cli } from "@opencode/schema/cli"
import { cliRunName, cliRunSummary, cliRunTail, composerCliRuns, runningCliRuns } from "./cli-runs"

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

describe("composerCliRuns", () => {
  test("returns running runs for the session sorted oldest first", () => {
    const runs = [
      makeRun({ runId: "run_3", state: "running", originSessionID: "ses_a", startedAt: 3000 }),
      makeRun({ runId: "run_1", state: "running", originSessionID: "ses_a", startedAt: 1000 }),
      makeRun({ runId: "run_2", state: "running", originSessionID: "ses_a", startedAt: 2000 }),
    ]

    expect(composerCliRuns(runs, "ses_a").map((r) => r.runId)).toEqual(["run_1", "run_2", "run_3"])
  })

  test("drops runs from other sessions and non-running runs", () => {
    const runs = [
      makeRun({ runId: "run_1", state: "running", originSessionID: "ses_b", startedAt: 1000 }),
      makeRun({ runId: "run_2", state: "completed", originSessionID: "ses_a", startedAt: 2000 }),
      makeRun({ runId: "run_3", state: "running", originSessionID: "ses_a", startedAt: 3000 }),
    ]

    expect(composerCliRuns(runs, "ses_a").map((r) => r.runId)).toEqual(["run_3"])
  })

  test("returns empty array for no matching runs", () => {
    expect(composerCliRuns([], "ses_a")).toEqual([])
  })
})

describe("cliRunSummary", () => {
  test("returns undefined for an empty list", () => {
    expect(cliRunSummary([])).toBeUndefined()
  })

  test("returns the cli, extra 0, and startedAt for a single run", () => {
    const runs = [makeRun({ cli: "claude", startedAt: 1000 })]
    expect(cliRunSummary(runs)).toEqual({ cli: "claude", extra: 0, startedAt: 1000 })
  })

  test("returns first cli, extra count, and oldest startedAt for three runs", () => {
    const runs = [
      makeRun({ runId: "run_1", cli: "claude", startedAt: 1000 }),
      makeRun({ runId: "run_2", cli: "agy", startedAt: 2000 }),
      makeRun({ runId: "run_3", cli: "agy", startedAt: 3000 }),
    ]

    expect(cliRunSummary(runs)).toEqual({ cli: "claude", extra: 2, startedAt: 1000 })
  })
})

describe("cliRunName", () => {
  test("prefers the title the run gave its mirror session", () => {
    const run = makeRun({ mirrorSessionID: "ses_m1", mirrorTitle: "claude · Count to forty" })
    expect(cliRunName(run, () => "stale cached title")).toBe("claude · Count to forty")
  })

  test("returns mirror session title when mirrorSessionID and title are present", () => {
    const run = makeRun({ mirrorSessionID: "ses_m1" })
    expect(cliRunName(run, (id) => (id === "ses_m1" ? "Mirror session title" : undefined))).toBe("Mirror session title")
  })

  test("falls back to cli when mirrorSessionID is set but title returns undefined", () => {
    const run = makeRun({ cli: "agy", mirrorSessionID: "ses_m1" })
    expect(cliRunName(run, () => undefined)).toBe("agy")
  })

  test("falls back to cli when mirrorSessionID is absent", () => {
    const run = makeRun({ cli: "claude" })
    expect(cliRunName(run, () => "some title")).toBe("claude")
  })
})

describe("cliRunTail", () => {
  test("returns undefined for a settled run", () => {
    expect(cliRunTail(makeRun({ state: "completed", textTail: "done" }))).toBeUndefined()
    expect(cliRunTail(makeRun({ state: "error", textTail: "boom" }))).toBeUndefined()
  })

  test("returns undefined when the run has no output yet", () => {
    expect(cliRunTail(makeRun({ textTail: "" }))).toBeUndefined()
    expect(cliRunTail(makeRun({ textTail: "  \n\t " }))).toBeUndefined()
  })

  test("returns the last non-empty line, whitespace collapsed", () => {
    expect(cliRunTail(makeRun({ textTail: "first line\nsecond   line\n\n" }))).toBe("second line")
  })

  test("caps the line at 200 characters, keeping the end", () => {
    const tail = cliRunTail(makeRun({ textTail: "a".repeat(250) }))
    expect(tail).toBe("…" + "a".repeat(199))
    expect(tail!.length).toBe(200)
  })
})
