import { describe, expect, test } from "bun:test"
import { mirrorTitle, turnFooter, turnOpenText } from "./mirror.js"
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

describe("turnFooter", () => {
  const base: TurnResult = {
    runId: "r1",
    cli: "agy",
    status: "completed",
    text: "done",
    durationMs: 1500,
    exitCode: 0,
  }

  test("returns a duration footer with status and exit code", () => {
    expect(turnFooter(base)).toBe("_completed in 1.5s, exit 0_")
  })

  test("appends usage, cost and the conversation id", () => {
    const out = turnFooter({
      ...base,
      usage: { input_tokens: 12, output_tokens: 0, cache_read: 3 },
      costUsd: 0.0123,
      conversationId: "conv-9",
    })
    expect(out).toBe(
      "_completed in 1.5s, exit 0 · usage: input_tokens 12, cache_read 3 · cost: $0.0123 · conversation: conv-9_",
    )
  })

  test("reports the error of a failed turn", () => {
    const out = turnFooter({ ...base, status: "error", text: "", error: "boom", exitCode: 1 })
    expect(out).toBe("_error in 1.5s, exit 1 · error: boom_")
  })

  test("omits the exit code when the process never produced one", () => {
    const out = turnFooter({ ...base, status: "timeout", exitCode: null })
    expect(out).toBe("_timeout in 1.5s_")
  })

  test("the answer text never appears in the footer", () => {
    const out = turnFooter({ ...base, text: "this is the answer content" })
    expect(out).not.toContain("this is the answer content")
  })
})
