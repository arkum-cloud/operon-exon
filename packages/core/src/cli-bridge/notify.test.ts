import { describe, expect, test } from "bun:test"
import { buildNotice, createDeduper, formatCost, formatDuration, shouldNotify } from "./notify.js"

describe("formatDuration", () => {
  test("handles sub-second, second and minute boundaries", () => {
    expect(formatDuration(0)).toBe("< 1 s")
    expect(formatDuration(999)).toBe("< 1 s")
    expect(formatDuration(1000)).toBe("1 s")
    expect(formatDuration(42_000)).toBe("42 s")
    expect(formatDuration(59_000)).toBe("59 s")
    expect(formatDuration(60_000)).toBe("1 min 00 s")
    expect(formatDuration(725_000)).toBe("12 min 05 s")
  })

  test("groups thousands of minutes with a plain space", () => {
    const long = formatDuration(74_405_000)
    expect(long).toBe("1 240 min 05 s")
    expect(long.includes("\u202f")).toBe(false)
    expect(long.includes("\u00a0")).toBe(false)
  })

  test("returns a placeholder for invalid durations", () => {
    expect(formatDuration(-1)).toBe("?")
    expect(formatDuration(Number.NaN)).toBe("?")
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("?")
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe("?")
  })
})

describe("formatCost", () => {
  test("formats valid usd values", () => {
    expect(formatCost(0)).toBe("$0.00")
    expect(formatCost(0.0705)).toBe("$0.07")
    expect(formatCost(0.004)).toBe("$0.004")
    expect(formatCost(12.5)).toBe("$12.50")
  })

  test("returns undefined for missing or invalid values", () => {
    expect(formatCost(undefined)).toBeUndefined()
    expect(formatCost(-0.01)).toBeUndefined()
    expect(formatCost(Number.NaN)).toBeUndefined()
    expect(formatCost(Number.POSITIVE_INFINITY)).toBeUndefined()
  })
})

describe("buildNotice", () => {
  test("formats every settled status, groups answer chars and omits the run id", () => {
    const completed = buildNotice({
      runId: "run-secret-1",
      cli: "claude",
      status: "completed",
      durationMs: 42_000,
      answerChars: 1240,
      costUsd: 0.0705,
      conversationId: "conv-42",
    })
    expect(completed).toBe("cli-bridge · claude · terminé · 42 s · 1 240 car. · $0.07 · conversation conv-42")
    expect(completed.includes("run-secret-1")).toBe(false)
    expect(completed.includes("\u202f")).toBe(false)
    expect(/[\r\n]/.test(completed)).toBe(false)

    const timeout = buildNotice({
      runId: "run-2",
      cli: "agy",
      status: "timeout",
      durationMs: 725_000,
      answerChars: 12_500,
      costUsd: 0.004,
      conversationId: "conv-t",
    })
    expect(timeout).toBe(
      "cli-bridge · agy · délai dépassé · après 12 min 05 s · 12 500 car. · $0.004 · conversation conv-t",
    )

    const killed = buildNotice({
      runId: "run-3",
      cli: "claude",
      status: "killed",
      durationMs: 59_000,
      answerChars: 0,
      conversationId: "conv-k",
    })
    expect(killed).toBe("cli-bridge · claude · interrompu · 59 s · conversation conv-k")
  })

  test("falls back to a generic cli name and an unknown reason", () => {
    const notice = buildNotice({
      runId: "run-4",
      cli: "   ",
      status: "error",
      durationMs: 500,
      answerChars: 999,
    })
    expect(notice).toBe("cli-bridge · cli · échec · < 1 s · raison inconnue")
  })

  test("clips the error to 200 chars and collapses newlines", () => {
    const notice = buildNotice({
      runId: "run-err",
      cli: "claude",
      status: "error",
      durationMs: 1000,
      answerChars: 0,
      error: `première ligne\ndeuxième ligne\r\n${"a".repeat(250)}`,
      costUsd: 0.01,
      conversationId: "conv-e",
    })

    expect(/[\r\n]/.test(notice)).toBe(false)
    const parts = notice.split(" · ")
    expect(parts[0]).toBe("cli-bridge")
    expect(parts[1]).toBe("claude")
    expect(parts[2]).toBe("échec")
    expect(parts[3]).toBe("1 s")
    expect(parts[4]?.startsWith("raison : ")).toBe(true)
    const reason = (parts[4] ?? "").slice("raison : ".length)
    expect(reason.length).toBe(200)
    expect(reason.startsWith("première ligne deuxième ligne a")).toBe(true)
    expect(parts[5]).toBe("$0.01")
    expect(parts[6]).toBe("conversation conv-e")
  })

  test("clips the whole notice to 500 chars", () => {
    const notice = buildNotice({
      runId: "run-long",
      cli: "claude",
      status: "error",
      durationMs: 1000,
      answerChars: 0,
      error: "x".repeat(4000),
      conversationId: "c".repeat(400),
    })
    expect(notice.length).toBe(500)
    expect(notice.endsWith("…")).toBe(true)
  })
})

describe("shouldNotify", () => {
  test("returns false for killed", () => {
    expect(shouldNotify("killed")).toBe(false)
  })

  test("returns true for completed, error and timeout", () => {
    expect(shouldNotify("completed")).toBe(true)
    expect(shouldNotify("error")).toBe(true)
    expect(shouldNotify("timeout")).toBe(true)
  })
})

describe("createDeduper", () => {
  test("marks a run id once", () => {
    const deduper = createDeduper(200)
    expect(deduper.mark("run-1")).toBe(true)
    expect(deduper.mark("run-1")).toBe(false)
    expect(deduper.mark("run-2")).toBe(true)
  })

  test("evicts the oldest id first once the cap is reached", () => {
    const deduper = createDeduper(200)
    for (let i = 0; i < 200; i += 1) expect(deduper.mark(`id-${i}`)).toBe(true)
    expect(deduper.mark("id-0")).toBe(false)

    // Inserting id-200 evicts id-0, so id-0 is markable again and its
    // re-insertion evicts id-1.
    expect(deduper.mark("id-200")).toBe(true)
    expect(deduper.mark("id-199")).toBe(false)
    expect(deduper.mark("id-1")).toBe(false)
    expect(deduper.mark("id-0")).toBe(true)
    expect(deduper.mark("id-1")).toBe(true)
  })

  test("keeps independent state per instance", () => {
    const first = createDeduper(2)
    const second = createDeduper(2)
    expect(first.mark("run-1")).toBe(true)
    expect(second.mark("run-1")).toBe(true)
  })
})
