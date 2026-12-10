import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Scope } from "effect"
import { approvalEnv, buildSnapshot, evictFinished, liveChunk, tailText } from "./registry.js"
import { emptyAccumulator } from "./types.js"
import type { TurnRequest, TurnResult, TurnStatus } from "./types.js"

// ---------------------------------------------------------------------------
// Helpers for constructing RunRecord-like objects (structural duck-typing)
// ---------------------------------------------------------------------------

async function makeDeferred() {
  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* Deferred.make<TurnResult>()
    }),
  )
}

async function makeScope() {
  return Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      return scope
    }),
  )
}

function makeReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    cli: "claude",
    prompt: "hi",
    cwd: "/repo",
    permission: "edits",
    timeoutMs: 60_000,
    ...overrides,
  }
}

async function makeRecord(
  overrides: {
    settled?: boolean
    state?: "running" | TurnStatus
    startedAt?: number
    result?: TurnResult
    stderrText?: string
    conversationId?: string
    originSessionID?: string
    mirrorSessionID?: string
  } = {},
) {
  const deferred = await makeDeferred()
  const scope = await makeScope()
  return {
    runId: "run_test01",
    req: makeReq(),
    startedAt: overrides.startedAt ?? Date.now() - 500,
    acc: emptyAccumulator(),
    stderr: overrides.stderrText ?? "",
    exitCode: null as number | null,
    settled: overrides.settled ?? false,
    state: (overrides.state ?? "running") as "running" | TurnStatus,
    result: overrides.result,
    scope,
    deferred,
    conversationId: overrides.conversationId,
    originSessionID: overrides.originSessionID,
    mirrorSessionID: overrides.mirrorSessionID,
    handle: undefined,
  }
}

// ---------------------------------------------------------------------------
// approvalEnv
// ---------------------------------------------------------------------------

describe("approvalEnv", () => {
  const approvals = { url: "http://127.0.0.1:4321/approve", token: "tok", mcpConfigPath: "/state/mcp.json" }

  test("names the broker and the run the shim reports", () => {
    expect(approvalEnv(approvals, "run_abc", "conv_1")).toEqual({
      CLI_BRIDGE_PERM_URL: "http://127.0.0.1:4321/approve",
      CLI_BRIDGE_PERM_TOKEN: "tok",
      CLI_BRIDGE_RUN_ID: "run_abc",
      CLI_BRIDGE_CONV_ID: "conv_1",
    })
  })

  test("sends an empty conversation id for a fresh turn", () => {
    expect(approvalEnv(approvals, "run_abc", undefined).CLI_BRIDGE_CONV_ID).toBe("")
  })

  test("names exactly the variables the embedded shim reads", async () => {
    const source = await Bun.file(new URL("./permission-mcp.ts", import.meta.url)).text()
    for (const name of Object.keys(approvalEnv(approvals, "run_abc", "conv_1"))) {
      expect(source).toContain(`process.env.${name}`)
    }
  })
})

// ---------------------------------------------------------------------------
// liveChunk
// ---------------------------------------------------------------------------

describe("liveChunk", () => {
  test("returns undefined when answer is at or below previous", () => {
    expect(liveChunk("hello", 5)).toBeUndefined()
    expect(liveChunk("hello", 10)).toBeUndefined()
    expect(liveChunk("", 0)).toBeUndefined()
  })

  test("returns delta and updated previous on growth", () => {
    const result = liveChunk("hello world", 5)
    expect(result).toEqual({ delta: " world", previous: 11 })
  })

  test("returns the full string when previous is 0", () => {
    const result = liveChunk("abc", 0)
    expect(result).toEqual({ delta: "abc", previous: 3 })
  })

  test("successive ticks advance previous and emit only new bytes", () => {
    const answer1 = "hello"
    const r1 = liveChunk(answer1, 0)
    expect(r1).toEqual({ delta: "hello", previous: 5 })

    const answer2 = "hello world"
    const r2 = liveChunk(answer2, r1!.previous)
    expect(r2).toEqual({ delta: " world", previous: 11 })

    const r3 = liveChunk(answer2, r2!.previous)
    expect(r3).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// tailText
// ---------------------------------------------------------------------------

describe("tailText", () => {
  test("returns text unchanged when at or below max", () => {
    expect(tailText("abc", 10)).toBe("abc")
    expect(tailText("abc", 3)).toBe("abc")
  })

  test("returns tail with omission prefix when exceeds max", () => {
    const result = tailText("abcdefgh", 4)
    expect(result).toContain("4 earlier characters omitted")
    expect(result.endsWith("efgh")).toBe(true)
  })

  test("empty string returns empty string", () => {
    expect(tailText("", 100)).toBe("")
  })
})

// ---------------------------------------------------------------------------
// buildSnapshot
// ---------------------------------------------------------------------------

describe("buildSnapshot", () => {
  test("running record has state running and computed durationMs", async () => {
    const record = await makeRecord({ state: "running", startedAt: Date.now() - 200 })
    const snap = buildSnapshot(record)
    expect(snap.runId).toBe("run_test01")
    expect(snap.state).toBe("running")
    expect(snap.durationMs).toBeGreaterThanOrEqual(0)
    expect(snap.exitCode).toBeNull()
  })

  test("settled record uses result.durationMs", async () => {
    const result: TurnResult = {
      runId: "run_test01",
      cli: "claude",
      status: "completed",
      text: "hello",
      durationMs: 1234,
      exitCode: 0,
    }
    const record = await makeRecord({ settled: true, state: "completed", result })
    const snap = buildSnapshot(record)
    expect(snap.state).toBe("completed")
    expect(snap.durationMs).toBe(1234)
  })

  test("textTail reflects accumulated answer", async () => {
    const record = await makeRecord()
    record.acc.answer = "a".repeat(5000)
    const snap = buildSnapshot(record)
    expect(snap.textTail.length).toBeLessThanOrEqual(4100) // allow for prefix
    expect(snap.answerChars).toBe(5000)
  })

  test("stderrTail reflects stderr content", async () => {
    const record = await makeRecord({ stderrText: "some error output" })
    const snap = buildSnapshot(record)
    expect(snap.stderrTail).toBe("some error output")
  })

  test("conversationId from acc takes precedence over record field", async () => {
    const record = await makeRecord({ conversationId: "fallback" })
    record.acc.conversationId = "from-acc"
    const snap = buildSnapshot(record)
    expect(snap.conversationId).toBe("from-acc")
  })

  test("conversationId falls back to record field when acc has none", async () => {
    const record = await makeRecord({ conversationId: "record-cid" })
    const snap = buildSnapshot(record)
    expect(snap.conversationId).toBe("record-cid")
  })

  test("notes is undefined when empty", async () => {
    const record = await makeRecord()
    const snap = buildSnapshot(record)
    expect(snap.notes).toBeUndefined()
  })

  test("notes is populated when acc has notes", async () => {
    const record = await makeRecord()
    record.acc.notes.push("truncated")
    const snap = buildSnapshot(record)
    expect(snap.notes).toEqual(["truncated"])
  })

  test("originSessionID is forwarded when present", async () => {
    const record = await makeRecord({ startedAt: 1000, originSessionID: "ses_abc" })
    const snap = buildSnapshot(record)
    expect(snap.originSessionID).toBe("ses_abc")
    expect(snap.startedAt).toBe(1000)
  })

  test("originSessionID key is absent when not set", async () => {
    const record = await makeRecord()
    const snap = buildSnapshot(record)
    expect("originSessionID" in snap).toBe(false)
  })

  test("mirrorSessionID is forwarded when present", async () => {
    const record = await makeRecord({ mirrorSessionID: "ses_mirror01" })
    const snap = buildSnapshot(record)
    expect(snap.mirrorSessionID).toBe("ses_mirror01")
  })

  test("mirrorSessionID key is absent when not set", async () => {
    const record = await makeRecord()
    const snap = buildSnapshot(record)
    expect("mirrorSessionID" in snap).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// evictFinished
// ---------------------------------------------------------------------------

describe("evictFinished", () => {
  test("does nothing when finished count is at or below max", async () => {
    const records = new Map<string, Awaited<ReturnType<typeof makeRecord>>>()
    const r = await makeRecord({ settled: true })
    records.set("r1", r)
    evictFinished(records, 2)
    expect(records.size).toBe(1)
  })

  test("evicts oldest finished runs when above max", async () => {
    const records = new Map<string, Awaited<ReturnType<typeof makeRecord>>>()
    for (let i = 0; i < 5; i++) {
      const r = await makeRecord({ settled: true, startedAt: i * 1000 })
      records.set(`r${i}`, r)
    }
    // Max of 3 finished: should keep r2, r3, r4 (newest 3).
    evictFinished(records, 3)
    expect(records.size).toBe(3)
    expect(records.has("r0")).toBe(false)
    expect(records.has("r1")).toBe(false)
    expect(records.has("r4")).toBe(true)
  })

  test("running (unsettled) records are never evicted", async () => {
    const records = new Map<string, Awaited<ReturnType<typeof makeRecord>>>()
    for (let i = 0; i < 3; i++) {
      const r = await makeRecord({ settled: true, startedAt: i * 1000 })
      records.set(`finished${i}`, r)
    }
    const running = await makeRecord({ settled: false, startedAt: 0 })
    records.set("running", running)
    // Max of 1 finished: evicts 2 finished, never the running one.
    evictFinished(records, 1)
    expect(records.has("running")).toBe(true)
    expect(records.size).toBe(2) // 1 kept finished + 1 running
  })
})
