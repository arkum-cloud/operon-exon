import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { createStore } from "./store.js"
import { allowKey, createBroker, derivePreview } from "./permissions.js"
import type { StoragePort } from "./store.js"
import type { StorageScanOptions, StorageScanResult } from "@opencode/plugin/storage"
import type { Schema } from "effect"

// ---------------------------------------------------------------------------
// In-memory StoragePort (same pattern as store.test.ts)
// ---------------------------------------------------------------------------

function makeMemPort(): StoragePort {
  const data = new Map<string, Schema.Json>()
  return {
    get: (key) => Effect.sync(() => data.get(key)),
    set: (key, value) => Effect.sync(() => void data.set(key, value)),
    remove: (key) => Effect.sync(() => void data.delete(key)),
    scan: (opts: StorageScanOptions) =>
      Effect.sync((): StorageScanResult => {
        const all = [...data.entries()]
          .filter(([k]) => k.startsWith(opts.prefix))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        const start = opts.after ? all.findIndex(([k]) => k > opts.after!) : 0
        const slice = all.slice(start < 0 ? all.length : start, start < 0 ? undefined : start + (opts.limit ?? 1000))
        return { entries: slice.map(([key, value]) => ({ key, value })) }
      }),
  }
}

async function makeStore() {
  const store = createStore(makeMemPort())
  await Effect.runPromise(store.load)
  return store
}

function scoped<A>(eff: Effect.Effect<A, never, never>): Promise<A> {
  return Effect.runPromise(eff)
}

// ---------------------------------------------------------------------------
// derivePreview
// ---------------------------------------------------------------------------

describe("derivePreview", () => {
  test("Bash — extracts command field", () => {
    expect(derivePreview("Bash", { command: "echo hello" })).toBe("echo hello")
  })

  test("Bash — extracts cmd field when command is absent", () => {
    expect(derivePreview("Bash", { cmd: "ls -la" })).toBe("ls -la")
  })

  test("Write — extracts file_path", () => {
    expect(derivePreview("Write", { file_path: "/etc/foo", content: "bar" })).toBe("/etc/foo")
  })

  test("WebFetch — extracts url", () => {
    expect(derivePreview("WebFetch", { url: "https://example.com" })).toBe("https://example.com")
  })

  test("unknown tool — returns first non-empty string value", () => {
    const result = derivePreview("SomeTool", { a: "", b: "hello" })
    expect(result).toBe("hello")
  })

  test("empty object — returns empty string", () => {
    expect(derivePreview("SomeTool", {})).toBe("")
  })

  test("non-object input — returns empty string for null", () => {
    expect(derivePreview("Bash", null)).toBe("")
  })

  test("non-object input — returns string sliced to 200", () => {
    const long = "x".repeat(300)
    expect(derivePreview("Bash", long)).toBe("x".repeat(200))
  })

  test("strips newlines from preview", () => {
    expect(derivePreview("Bash", { command: "echo\nhello\nworld" })).toBe("echo hello world")
  })

  test("clips preview to 200 chars", () => {
    const long = "a".repeat(300)
    expect(derivePreview("Bash", { command: long })).toHaveLength(200)
  })
})

// ---------------------------------------------------------------------------
// allowKey
// ---------------------------------------------------------------------------

describe("allowKey", () => {
  test("with conversationId", () => {
    expect(allowKey("claude", "conv1", "Bash")).toBe("claude:conv1:Bash")
  })

  test("without conversationId uses '-'", () => {
    expect(allowKey("claude", undefined, "Write")).toBe("claude:-:Write")
  })

  test("agy cli", () => {
    expect(allowKey("agy", "cid", "Edit")).toBe("agy:cid:Edit")
  })
})

// ---------------------------------------------------------------------------
// Broker — end to end via real loopback fetch
// ---------------------------------------------------------------------------

describe("broker — end to end", () => {
  test("request stays pending and appears in list()", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 5000 })

          // Start a request without awaiting it (it will block).
          const requestPromise = Effect.runPromise(
            broker.request({ runId: "run1", cli: "claude", tool: "Bash", input: { command: "ls" } }),
          )

          // Give the request time to register in the pending map.
          yield* Effect.sleep(10)

          const list = yield* broker.list()
          expect(list.length).toBe(1)
          expect(list[0].runId).toBe("run1")
          expect(list[0].tool).toBe("Bash")
          expect(list[0].preview).toBe("ls")

          // Decide to clean up.
          yield* broker.decide(list[0].id, "allow")
          const decision = yield* Effect.promise(() => requestPromise)
          expect(decision).toBe("allow")
        }),
      ),
    )
  })

  test("decide('allow') resolves the pending request", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 5000 })
          const requestPromise = Effect.runPromise(
            broker.request({ runId: "r1", cli: "claude", tool: "Write", input: { file_path: "/tmp/x" } }),
          )
          yield* Effect.sleep(10)
          const [item] = yield* broker.list()
          const found = yield* broker.decide(item.id, "allow")
          expect(found).toBe(true)
          expect(yield* Effect.promise(() => requestPromise)).toBe("allow")
        }),
      ),
    )
  })

  test("decide('always') resolves as allow and short-circuits the next request", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 5000 })
          const requestPromise = Effect.runPromise(
            broker.request({
              runId: "r1",
              cli: "claude",
              conversationId: "cid1",
              tool: "Bash",
              input: { command: "rm -rf" },
            }),
          )
          yield* Effect.sleep(10)
          const [item] = yield* broker.list()
          yield* broker.decide(item.id, "always")
          expect(yield* Effect.promise(() => requestPromise)).toBe("allow")

          // Subsequent request for same cli+cid+tool short-circuits immediately.
          const second = yield* broker.request({
            runId: "r2",
            cli: "claude",
            conversationId: "cid1",
            tool: "Bash",
            input: { command: "rm -rf" },
          })
          expect(second).toBe("allow")
          // No new pending entry was created.
          expect((yield* broker.list()).length).toBe(0)
        }),
      ),
    )
  })

  test("bad token returns 401", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 5000 })
          const res = yield* Effect.promise(() =>
            fetch(`${broker.url}/permission`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-cli-bridge-token": "bad-token" },
              body: JSON.stringify({ runId: "r1", tool: "Bash" }),
            }),
          )
          expect(res.status).toBe(401)
        }),
      ),
    )
  })

  test("TTL expires as deny and drops the entry", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 50 })
          const requestPromise = Effect.runPromise(
            broker.request({ runId: "r1", cli: "claude", tool: "Edit", input: {} }),
          )
          const decision = yield* Effect.promise(() => requestPromise)
          expect(decision).toBe("deny")
          expect((yield* broker.list()).length).toBe(0)
        }),
      ),
    )
  })

  test("revokeRun denies all pending entries for that run", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 5000 })
          const p1 = Effect.runPromise(broker.request({ runId: "run_a", cli: "claude", tool: "Bash", input: {} }))
          const p2 = Effect.runPromise(broker.request({ runId: "run_a", cli: "claude", tool: "Write", input: {} }))
          const p3 = Effect.runPromise(broker.request({ runId: "run_b", cli: "claude", tool: "Edit", input: {} }))
          yield* Effect.sleep(10)
          yield* broker.revokeRun("run_a")
          expect(yield* Effect.promise(() => p1)).toBe("deny")
          expect(yield* Effect.promise(() => p2)).toBe("deny")
          // run_b's entry is still pending — clean it up.
          const list = yield* broker.list()
          expect(list.length).toBe(1)
          expect(list[0].runId).toBe("run_b")
          yield* broker.decide(list[0].id, "deny")
          expect(yield* Effect.promise(() => p3)).toBe("deny")
        }),
      ),
    )
  })

  test("HTTP POST to /permission returns decision", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 5000 })
          // Start a fetch in the background (will block until decided).
          const fetchPromise = Effect.runPromise(
            Effect.promise(() =>
              fetch(`${broker.url}/permission`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-cli-bridge-token": broker.token },
                body: JSON.stringify({ runId: "r1", tool: "Bash", input: { command: "echo hi" } }),
              }).then((r) => r.json()),
            ),
          )
          // Wait for the request to arrive.
          yield* Effect.sleep(50)
          const list = yield* broker.list()
          expect(list.length).toBe(1)
          yield* broker.decide(list[0].id, "allow")
          const rawBody = yield* Effect.promise(() => fetchPromise)
          const body = rawBody as { decision: string }
          expect(body.decision).toBe("allow")
        }),
      ),
    )
  })

  test("wrong path returns 404", async () => {
    const store = await makeStore()
    await scoped(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* createBroker({ store, ttlMs: 5000 })
          const res = yield* Effect.promise(() => fetch(`${broker.url}/unknown`, { method: "GET" }))
          expect(res.status).toBe(404)
        }),
      ),
    )
  })
})
