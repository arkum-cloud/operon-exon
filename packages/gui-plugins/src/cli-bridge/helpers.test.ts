import { describe, expect, test } from "bun:test"
import type { Cli } from "@opencode/schema/cli"
import { ago, compactPath, elapsed, filterRows, formatCost, shortId, statusColor, statusKey } from "./helpers"

const conversation = (over: Partial<Cli.Conversation>): Cli.Conversation => ({
  conversationId: "conv_1",
  cli: "claude",
  cwd: "/home/dev/projects/arkum",
  updatedAt: 1,
  ...over,
})

describe("filterRows", () => {
  const rows = [
    conversation({ conversationId: "conv_alpha", cli: "claude", cwd: "/srv/app", model: "opus", lastStatus: "error" }),
    conversation({ conversationId: "conv_beta", cli: "agy", cwd: "/srv/site", model: "gemini" }),
  ]

  test("returns every row for an empty query", () => {
    expect(filterRows(rows, "   ")).toEqual(rows)
  })

  test("matches every term across the columns the table shows", () => {
    expect(filterRows(rows, "agy gemini")).toEqual([rows[1]])
    expect(filterRows(rows, "CLAUDE error")).toEqual([rows[0]])
    expect(filterRows(rows, "site")).toEqual([rows[1]])
  })

  test("drops a row missing one of the terms", () => {
    expect(filterRows(rows, "agy opus")).toEqual([])
  })
})

describe("formatCost", () => {
  test("keeps a cheap turn visible", () => {
    expect(formatCost(0)).toBe("$0.00")
    expect(formatCost(0.0004)).toBe("$0.0004")
    expect(formatCost(0.0421)).toBe("$0.042")
    expect(formatCost(3.5)).toBe("$3.50")
  })

  test("reports nothing for an absent or invalid cost", () => {
    expect(formatCost(undefined)).toBeUndefined()
    expect(formatCost(-1)).toBeUndefined()
    expect(formatCost(Number.NaN)).toBeUndefined()
  })
})

describe("compactPath", () => {
  test("keeps the last two segments", () => {
    expect(compactPath("/home/dev/projects/arkum/")).toBe("…/projects/arkum")
    expect(compactPath("/srv/app")).toBe("/srv/app")
    expect(compactPath("/")).toBe("/")
  })
})

describe("shortId", () => {
  test("cuts only an id longer than the column", () => {
    expect(shortId("conv_short")).toBe("conv_short")
    expect(shortId("5f2b8c1e-9a44-4c1f")).toBe("5f2b8c1e-9a4…")
  })
})

describe("status", () => {
  test("names each terminal status", () => {
    expect(statusKey("completed")).toBe("status.completed")
    expect(statusKey("error")).toBe("status.error")
    expect(statusKey("timeout")).toBe("status.timeout")
    expect(statusKey("cancelled")).toBe("status.cancelled")
  })

  test("colors a status from the app's tokens", () => {
    expect(statusColor("completed")).toContain("--text-success-base")
    expect(statusColor("error")).toContain("--text-critical-base")
    expect(statusColor("timeout")).toContain("--text-warning-base")
    expect(statusColor("cancelled")).toContain("--text-weak")
    expect(statusColor(undefined)).toBeUndefined()
  })
})

describe("elapsed", () => {
  test("shows seconds below a minute, then minutes", () => {
    expect(elapsed(0)).toBe("0s")
    expect(elapsed(59)).toBe("59s")
    expect(elapsed(184)).toBe("3m 4s")
  })
})

describe("ago", () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0)

  test("reads a past instant in the locale", () => {
    expect(ago(now - 2 * 3_600_000, "en", now)).toBe("2 hr. ago")
    expect(ago(now - 3 * 86_400_000, "en", now)).toBe("3 days ago")
  })

  test("keeps the placeholder for an unknown instant", () => {
    expect(ago(0, "en", now)).toBe("—")
    expect(ago(Number.NaN, "en", now)).toBe("—")
  })
})
