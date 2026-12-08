import { describe, expect, test } from "bun:test"
import { mirrorTitle, turnCloseText, turnOpenText } from "./mirror.js"
import type { TurnResult } from "./types.js"

describe("mirrorTitle", () => {
  test("prefixes the cli name and flattens whitespace", () => {
    expect(mirrorTitle("agy", "  fix\n the   parser\t")).toBe("agy · fix the parser")
  })

  test("truncates a long prompt to a single ellipsis at the character budget", () => {
    const title = mirrorTitle("claude", "a".repeat(200))
    expect(title).toBe(`claude · ${"a".repeat(59)}…`)
    expect(title.length).toBe(69)
  })

  test("keeps a prompt exactly at the budget intact", () => {
    const prompt = "b".repeat(60)
    expect(mirrorTitle("agy", prompt)).toBe(`agy · ${prompt}`)
  })

  test("falls back to a generic title for a blank prompt", () => {
    expect(mirrorTitle("claude", " \n\t ")).toBe("claude · turn")
  })
})

describe("turnOpenText", () => {
  test("names the cli, the working directory and the prompt", () => {
    expect(turnOpenText("agy", "list the files", "/tmp/work")).toBe("**agy** in `/tmp/work`\n\nlist the files")
  })

  test("shows the model when one was requested", () => {
    expect(turnOpenText("claude", "go", "/w", "claude-sonnet-5-5-high")).toBe(
      "**claude (claude-sonnet-5-5-high)** in `/w`\n\ngo",
    )
  })
})

describe("turnCloseText", () => {
  const base: TurnResult = {
    runId: "r1",
    cli: "agy",
    status: "completed",
    text: "done",
    durationMs: 1500,
    exitCode: 0,
  }

  test("puts the answer first and a duration footer last", () => {
    expect(turnCloseText(base)).toBe("done\n\n_completed in 1.5s, exit 0_")
  })

  test("appends usage, cost and the conversation id inside the footer", () => {
    const out = turnCloseText({
      ...base,
      usage: { input_tokens: 12, output_tokens: 0, cache_read: 3 },
      costUsd: 0.0123,
      conversationId: "conv-9",
    })
    expect(out).toBe(
      "done\n\n_completed in 1.5s, exit 0 · usage: input_tokens 12, cache_read 3 · cost: $0.0123 · conversation: conv-9_",
    )
  })

  test("reports the error of a failed turn", () => {
    const out = turnCloseText({ ...base, status: "error", text: "", error: "boom", exitCode: 1 })
    expect(out).toBe("\n\n_error in 1.5s, exit 1 · error: boom_")
  })

  test("omits the exit code when the process never produced one", () => {
    const out = turnCloseText({ ...base, status: "timeout", exitCode: null })
    expect(out).toBe("done\n\n_timeout in 1.5s_")
  })
})
