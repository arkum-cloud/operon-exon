import { describe, expect, test } from "bun:test"
import { Cli } from "@opencode/schema/cli"
import { formatResult, formatRunning, formatStatus, turnHeader } from "./format.js"
import type { TurnResult } from "./types.js"

function result(overrides: Partial<TurnResult> = {}): TurnResult {
  return {
    runId: "run_1",
    cli: "claude",
    status: "completed",
    text: "done",
    durationMs: 5000,
    exitCode: 0,
    ...overrides,
  }
}

function snap(overrides: Partial<Cli.RunSnapshot> = {}): Cli.RunSnapshot {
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

describe("turnHeader", () => {
  test("minimal: cli, state, duration, no exit, no usage, no cost", () => {
    expect(turnHeader("claude", "completed", 42300, null)).toBe("claude · completed · 42.3s")
  })

  test("includes exit code when non-null", () => {
    expect(turnHeader("claude", "completed", 5000, 0)).toBe("claude · completed · 5.0s · exit 0")
  })

  test("formats input/output token usage", () => {
    expect(turnHeader("claude", "completed", 10000, null, { input_tokens: 8100, output_tokens: 4300 })).toBe(
      "claude · completed · 10.0s · 12.4k tokens (8.1k in / 4.3k out)",
    )
  })

  test("formats cost", () => {
    expect(turnHeader("claude", "completed", 10000, 0, undefined, 0.0812)).toBe(
      "claude · completed · 10.0s · exit 0 · $0.0812",
    )
  })

  test("sums positive values when input_tokens/output_tokens are absent", () => {
    expect(turnHeader("claude", "completed", 1000, null, { cache_tokens: 1500, write_tokens: 500 })).toBe(
      "claude · completed · 1.0s · 2.0k tokens",
    )
  })

  test("omits tokens line when all usage values are non-positive", () => {
    expect(turnHeader("claude", "completed", 1000, null, { cache_tokens: 0 })).toBe("claude · completed · 1.0s")
  })

  test("fmtK: values below 1000 are printed verbatim", () => {
    expect(turnHeader("agy", "error", 500, 1, { input_tokens: 998, output_tokens: 1 })).toBe(
      "agy · error · 0.5s · exit 1 · 999 tokens (998 in / 1 out)",
    )
  })
})

describe("formatResult", () => {
  test("produces header, meta, blank line, then answer", () => {
    const out = formatResult(result({ text: "hello world", conversationId: "conv_1" }))
    const lines = out.split("\n")
    expect(lines[0]).toContain("claude · completed")
    expect(lines[1]).toContain("runId: run_1")
    expect(lines[1]).toContain("conversation: conv_1")
    expect(lines[1]).toContain("answer 11 chars")
    expect(lines[2]).toBe("")
    expect(lines[3]).toBe("hello world")
  })

  test("omits conversationId when absent", () => {
    const out = formatResult(result({ text: "hi" }))
    expect(out).not.toContain("conversation:")
    expect(out).toContain("answer 2 chars")
  })

  test("appends error block", () => {
    const out = formatResult(result({ error: "timeout" }))
    expect(out).toContain("\nerror: timeout")
  })

  test("appends notes block", () => {
    const out = formatResult(result({ notes: ["text truncated", "raw lines dropped"] }))
    expect(out).toContain("\nnotes: text truncated; raw lines dropped")
  })
})

describe("formatRunning", () => {
  test("formats a running payload", () => {
    const out = formatRunning({ runId: "run_x", cli: "claude", conversationId: "conv_x" })
    expect(out).toBe("claude · running\nrunId: run_x · conversation: conv_x · poll with cli_status")
  })

  test("omits conversation from running payload when absent", () => {
    expect(formatRunning({ runId: "run_x", cli: "agy" })).toBe("agy · running\nrunId: run_x · poll with cli_status")
  })
})

describe("formatStatus", () => {
  test("produces header and meta with no tail for empty textTail", () => {
    const out = formatStatus(snap({ durationMs: 2000, answerChars: 42, eventCount: 5 }))
    const lines = out.split("\n")
    expect(lines[0]).toContain("claude · running · 2.0s")
    expect(lines[1]).toContain("answer 42 chars · 5 events")
    expect(out).not.toContain("--- tail ---")
  })

  test("includes tail section when textTail is non-empty", () => {
    const out = formatStatus(snap({ textTail: "partial answer", answerChars: 14 }))
    expect(out).toContain("--- tail ---")
    expect(out).toContain("partial answer")
  })

  test("caps tail at 2000 characters", () => {
    const long = "x".repeat(3000)
    const out = formatStatus(snap({ textTail: long }))
    const tail = out.split("--- tail ---\n")[1] ?? ""
    expect(tail.length).toBeLessThanOrEqual(2000 + 10) // small buffer for newline
  })

  test("includes stderr, error and notes when present", () => {
    const out = formatStatus(
      snap({
        stderrTail: "some stderr",
        error: "failed",
        notes: ["note 1", "note 2"],
        exitCode: 2,
        durationMs: 1500,
        state: "error",
      }),
    )
    expect(out).toContain("stderr: some stderr")
    expect(out).toContain("error: failed")
    expect(out).toContain("notes: note 1; note 2")
    expect(out).toContain("exit 2")
  })

  test("omits optional sections when all absent", () => {
    const out = formatStatus(snap())
    expect(out).not.toContain("stderr:")
    expect(out).not.toContain("error:")
    expect(out).not.toContain("notes:")
    expect(out).not.toContain("--- tail ---")
  })
})
