import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Cli } from "@opencode/schema/cli"
import {
  buildTurnRequest,
  clampTail,
  clampTimeout,
  formatStatus,
  resolveCwd,
  TIMEOUT_DEFAULT_MS,
  TIMEOUT_MAX_MS,
  TIMEOUT_MIN_MS,
} from "./cli.js"

function snapshot(overrides: Partial<Cli.RunSnapshot> = {}): Cli.RunSnapshot {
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

describe("buildTurnRequest", () => {
  test("rejects an unknown cli, naming the known ones", () => {
    const built = buildTurnRequest({ cli: "gemini", prompt: "hi" }, "/tmp")
    expect(built).toEqual({ error: "unknown cli: gemini; known: claude, agy" })
  })

  test("rejects an empty prompt", () => {
    const built = buildTurnRequest({ cli: "claude", prompt: "" }, "/tmp")
    expect(built).toEqual({ error: "prompt must be a non-empty string" })
  })

  test("rejects a permission outside the three levels", () => {
    const built = buildTurnRequest({ cli: "claude", prompt: "hi", permission: "yolo" }, "/tmp")
    expect(built).toEqual({ error: "permission must be safe, edits or full" })
  })

  test("defaults the permission to edits and the timeout to ten minutes", () => {
    const built = buildTurnRequest({ cli: "claude", prompt: "hi" }, "/tmp")
    if ("error" in built) throw new Error(built.error)
    expect(built.req.permission).toBe("edits")
    expect(built.req.timeoutMs).toBe(TIMEOUT_DEFAULT_MS)
    expect(built.req.cwd).toBe("/tmp")
    expect(built.req.conversationId).toBeUndefined()
    expect(built.req.model).toBeUndefined()
    expect(built.req.maxBudgetUsd).toBeUndefined()
  })

  test("keeps a valid permission", () => {
    const built = buildTurnRequest({ cli: "agy", prompt: "hi", permission: "full" }, "/tmp")
    if ("error" in built) throw new Error(built.error)
    expect(built.req.cli).toBe("agy")
    expect(built.req.permission).toBe("full")
  })

  test("clamps the timeout at both bounds and drops a non-finite one", () => {
    expect(clampTimeout(10)).toBe(TIMEOUT_MIN_MS)
    expect(clampTimeout(0)).toBe(TIMEOUT_MIN_MS)
    expect(clampTimeout(9_999_999)).toBe(TIMEOUT_MAX_MS)
    expect(clampTimeout(Number.NaN)).toBe(TIMEOUT_DEFAULT_MS)
    expect(clampTimeout(undefined)).toBe(TIMEOUT_DEFAULT_MS)
    expect(clampTimeout(1_234.7)).toBe(1_234)
  })

  test("passes maxBudgetUsd through and keeps an explicit model and conversation", () => {
    const built = buildTurnRequest(
      { cli: "claude", prompt: "hi", model: "claude-haiku", conversationId: "abc", maxBudgetUsd: 1.5 },
      "/tmp",
    )
    if ("error" in built) throw new Error(built.error)
    expect(built.req.model).toBe("claude-haiku")
    expect(built.req.conversationId).toBe("abc")
    expect(built.req.maxBudgetUsd).toBe(1.5)
  })

  test("omits empty model and conversation id rather than storing empty strings", () => {
    const built = buildTurnRequest({ cli: "claude", prompt: "hi", model: "", conversationId: "" }, "/tmp")
    if ("error" in built) throw new Error(built.error)
    expect(built.req.model).toBeUndefined()
    expect(built.req.conversationId).toBeUndefined()
  })
})

describe("clampTail", () => {
  test("defaults to fifty and clamps into one to five hundred", () => {
    expect(clampTail(undefined)).toBe(50)
    expect(clampTail(0)).toBe(1)
    expect(clampTail(9_999)).toBe(500)
    expect(clampTail(12.9)).toBe(12)
  })
})

describe("resolveCwd", () => {
  test("falls back to the server directory when the value is empty", () => {
    expect(resolveCwd(undefined, "/tmp")).toEqual({ cwd: "/tmp" })
    expect(resolveCwd("", "/tmp")).toEqual({ cwd: "/tmp" })
  })

  test("rejects a regular file", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cli-plugin-"))
    try {
      const file = path.join(dir, "not-a-directory")
      writeFileSync(file, "")
      expect(resolveCwd(file, "/tmp")).toEqual({ error: `cwd is not a directory: ${file}` })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("rejects a path that does not exist", () => {
    const missing = path.join(os.tmpdir(), "cli-plugin-missing-" + Date.now())
    expect(resolveCwd(missing, "/tmp")).toEqual({ error: `cwd is not a directory: ${missing}` })
  })

  test("accepts a directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cli-plugin-"))
    try {
      expect(resolveCwd(dir, "/tmp")).toEqual({ cwd: dir })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("formatStatus", () => {
  test("keeps the in-flight fields and omits every absent optional one", () => {
    const out = formatStatus(snapshot({ textTail: "half an answer", answerChars: 15, durationMs: 42 }))
    expect(out).toEqual({
      runId: "run_1",
      cli: "claude",
      state: "running",
      textTail: "half an answer",
      answerChars: 15,
      exitCode: null,
      durationMs: 42,
      eventCount: 0,
      stderrTail: "",
    })
    expect("conversationId" in out).toBe(false)
    expect("usage" in out).toBe(false)
    expect("costUsd" in out).toBe(false)
    expect("error" in out).toBe(false)
    expect("notes" in out).toBe(false)
  })

  test("reports usage, cost, error and notes of a settled run", () => {
    const out = formatStatus(
      snapshot({
        state: "error",
        conversationId: "conv-1",
        textTail: "partial",
        answerChars: 7,
        usage: { input_tokens: 10, output_tokens: 4 },
        costUsd: 0.0123,
        error: "exited with code 1",
        exitCode: 1,
        durationMs: 1_500,
        eventCount: 9,
        stderrTail: "boom",
        notes: ["text truncated"],
      }),
    )
    expect(out).toEqual({
      runId: "run_1",
      cli: "claude",
      state: "error",
      conversationId: "conv-1",
      textTail: "partial",
      answerChars: 7,
      usage: { input_tokens: 10, output_tokens: 4 },
      costUsd: 0.0123,
      error: "exited with code 1",
      exitCode: 1,
      durationMs: 1_500,
      eventCount: 9,
      stderrTail: "boom",
      notes: ["text truncated"],
    })
  })

  test("drops an empty notes array instead of reporting it", () => {
    const out = formatStatus(snapshot({ notes: [] }))
    expect("notes" in out).toBe(false)
  })
})
