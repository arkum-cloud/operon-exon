import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Cli } from "@opencode/schema/cli"
import {
  KEY_ALLOW,
  KEY_CONV,
  KEY_TRANSCRIPT,
  allowStorageKey,
  convKey,
  createStore,
  entryFromTurnResult,
  transcriptKey,
} from "./store.js"
import type { ConversationEntry, StoragePort } from "./store.js"
import type { StorageScanOptions, StorageScanResult } from "@opencode/plugin/storage"
import type { Schema } from "effect"

// ---------------------------------------------------------------------------
// In-memory StoragePort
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

function run<A>(eff: Effect.Effect<A>): Promise<A> {
  return Effect.runPromise(eff)
}

// ---------------------------------------------------------------------------
// entryFromTurnResult
// ---------------------------------------------------------------------------

describe("entryFromTurnResult", () => {
  test("maps completed status and cost", () => {
    const entry = entryFromTurnResult(
      { cli: "claude", cwd: "/repo", model: "claude-sonnet" },
      { status: "completed", costUsd: 0.001, error: undefined },
      { now: 1_000_000 },
    )
    expect(entry.cli).toBe("claude")
    expect(entry.cwd).toBe("/repo")
    expect(entry.model).toBe("claude-sonnet")
    expect(entry.updatedAt).toBe(1_000_000)
    expect(entry.lastStatus).toBe("completed")
    expect(entry.lastCostUsd).toBe(0.001)
    expect(entry.lastError).toBeUndefined()
  })

  test("killed maps to cancelled", () => {
    const entry = entryFromTurnResult({ cli: "agy", cwd: "/", model: undefined }, { status: "killed" })
    expect(entry.lastStatus).toBe("cancelled")
    expect(entry.model).toBeUndefined()
  })

  test("the model the CLI reported wins over the requested one", () => {
    const entry = entryFromTurnResult(
      { cli: "claude", cwd: "/repo", model: "claude-sonnet-4-6" },
      { status: "completed", model: "claude-opus-5-5" },
    )
    expect(entry.model).toBe("claude-opus-5-5")
  })

  test("a reported model alone is stored", () => {
    const entry = entryFromTurnResult({ cli: "claude", cwd: "/repo" }, { status: "completed", model: "x" })
    expect(entry.model).toBe("x")
  })

  test("error field is clipped to 300 chars", () => {
    const long = "x".repeat(400)
    const entry = entryFromTurnResult({ cli: "claude", cwd: "/" }, { status: "error", error: long })
    expect(entry.lastError!.length).toBe(300)
  })
})

// ---------------------------------------------------------------------------
// Conversation CRUD
// ---------------------------------------------------------------------------

function makeEntry(overrides: Partial<ConversationEntry> = {}): ConversationEntry {
  return {
    cli: "claude",
    cwd: "/repo",
    updatedAt: Date.now(),
    ...overrides,
  }
}

describe("store — conversation", () => {
  test("put and get round-trip", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    const entry = makeEntry({ title: "my chat" })
    await run(store.conversation.put("conv1", entry))
    const got = await run(store.conversation.get("conv1"))
    expect(got?.title).toBe("my chat")
    expect(got?.cli).toBe("claude")
  })

  test("get returns undefined for unknown id", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    const got = await run(store.conversation.get("missing"))
    expect(got).toBeUndefined()
  })

  test("remove deletes from index and storage", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    await run(store.conversation.put("conv1", makeEntry()))
    await run(store.conversation.remove("conv1"))
    expect(await run(store.conversation.get("conv1"))).toBeUndefined()
    const list = await run(store.conversation.list())
    expect(list.length).toBe(0)
  })

  test("list returns newest first", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    await run(store.conversation.put("old", makeEntry({ updatedAt: 1000 })))
    await run(store.conversation.put("new", makeEntry({ updatedAt: 9000 })))
    const list = await run(store.conversation.list())
    expect(list[0].id).toBe("new")
    expect(list[1].id).toBe("old")
  })

  test("evicts oldest when count exceeds 200", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    // Insert 201 conversations with ascending timestamps.
    for (let i = 0; i < 201; i++) {
      await run(store.conversation.put(`c${i}`, makeEntry({ updatedAt: i + 1 })))
    }
    const list = await run(store.conversation.list())
    expect(list.length).toBe(200)
    // The oldest (c0, updatedAt=1) should have been evicted.
    expect(list.some((e) => e.id === "c0")).toBe(false)
    // The newest (c200, updatedAt=201) should still be present.
    expect(list.some((e) => e.id === "c200")).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Allow entries
// ---------------------------------------------------------------------------

describe("store — allow", () => {
  test("put and get round-trip", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    const entry: Cli.AllowEntry = { key: "mykey", tool: "Bash", addedAt: 100 }
    await run(store.allow.put(entry))
    const got = await run(store.allow.get("mykey"))
    expect(got?.tool).toBe("Bash")
    expect(got?.addedAt).toBe(100)
  })

  test("storage key uses KEY_ALLOW prefix", async () => {
    const port = makeMemPort()
    const store = createStore(port)
    await run(store.load)
    const entry: Cli.AllowEntry = { key: "k1", tool: "Write", addedAt: 1 }
    await run(store.allow.put(entry))
    // The storage key should be KEY_ALLOW + k1
    const stored = await run(port.get(KEY_ALLOW + "k1"))
    expect(stored).not.toBeUndefined()
    expect(allowStorageKey("k1")).toBe(KEY_ALLOW + "k1")
  })

  test("remove deletes from storage and index", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    await run(store.allow.put({ key: "k1", tool: "Edit", addedAt: 1 }))
    await run(store.allow.remove("k1"))
    expect(await run(store.allow.get("k1"))).toBeUndefined()
    expect((await run(store.allow.list())).length).toBe(0)
  })

  test("list returns all entries", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    await run(store.allow.put({ key: "a", tool: "Bash", addedAt: 1 }))
    await run(store.allow.put({ key: "b", tool: "Write", addedAt: 2 }))
    const list = await run(store.allow.list())
    expect(list.length).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

function makeTurn(overrides: Partial<Cli.Turn> = {}): Cli.Turn {
  return { at: Date.now(), prompt: "hi", answer: "hello", status: "completed", ...overrides }
}

describe("store — transcript", () => {
  test("append and read round-trip", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    const turn = makeTurn({ prompt: "test prompt" })
    await run(store.transcript.append("cid1", turn))
    const turns = await run(store.transcript.read("cid1"))
    expect(turns.length).toBe(1)
    expect(turns[0].prompt).toBe("test prompt")
  })

  test("read returns empty for missing conversationId", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    const turns = await run(store.transcript.read("does-not-exist"))
    expect(turns.length).toBe(0)
  })

  test("transcript is capped at 200 turns", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    for (let i = 0; i < 205; i++) {
      await run(store.transcript.append("cid", makeTurn({ prompt: `p${i}`, at: i })))
    }
    const turns = await run(store.transcript.read("cid"))
    expect(turns.length).toBe(200)
    // Oldest (p0..p4) should have been evicted; newest (p205) should be present.
    expect(turns[turns.length - 1].prompt).toBe("p204")
    expect(turns[0].prompt).toBe("p5")
  })

  test("transcript read respects limit", async () => {
    const store = createStore(makeMemPort())
    await run(store.load)
    for (let i = 0; i < 10; i++) await run(store.transcript.append("cid", makeTurn({ at: i })))
    const turns = await run(store.transcript.read("cid", 3))
    expect(turns.length).toBe(3)
  })

  test("storage key uses KEY_TRANSCRIPT prefix", () => {
    expect(transcriptKey("abc")).toBe(KEY_TRANSCRIPT + "abc")
  })
})

// ---------------------------------------------------------------------------
// Key helpers
// ---------------------------------------------------------------------------

describe("key helpers", () => {
  test("convKey uses KEY_CONV prefix", () => {
    expect(convKey("x")).toBe(KEY_CONV + "x")
  })

  test("allowStorageKey uses KEY_ALLOW prefix", () => {
    expect(allowStorageKey("y")).toBe(KEY_ALLOW + "y")
  })

  test("transcriptKey uses KEY_TRANSCRIPT prefix", () => {
    expect(transcriptKey("z")).toBe(KEY_TRANSCRIPT + "z")
  })
})

// ---------------------------------------------------------------------------
// load — populate from persisted state
// ---------------------------------------------------------------------------

describe("store — load", () => {
  test("load populates conversations from storage", async () => {
    const port = makeMemPort()
    // Pre-seed a conversation in storage using the first store.
    const store1 = createStore(port)
    await run(store1.load)
    await run(store1.conversation.put("loaded", makeEntry({ title: "seeded" })))

    // A second store with the same port should see it after load.
    const store2 = createStore(port)
    await run(store2.load)
    const got = await run(store2.conversation.get("loaded"))
    expect(got?.title).toBe("seeded")
  })

  test("load populates allow entries from storage", async () => {
    const port = makeMemPort()
    const store1 = createStore(port)
    await run(store1.load)
    await run(store1.allow.put({ key: "seeded", tool: "Bash", addedAt: 42 }))

    const store2 = createStore(port)
    await run(store2.load)
    const got = await run(store2.allow.get("seeded"))
    expect(got?.tool).toBe("Bash")
  })

  test("load skips corrupt values silently", async () => {
    const port = makeMemPort()
    // Write garbage directly into storage.
    await run(port.set(convKey("bad"), "not-an-object" as unknown as Schema.Json))
    await run(
      port.set(convKey("ok"), {
        cli: "claude",
        cwd: "/",
        updatedAt: 1,
      } as unknown as Schema.Json),
    )

    const store = createStore(port)
    await run(store.load)
    // "bad" is skipped, "ok" is loaded.
    expect(await run(store.conversation.get("bad"))).toBeUndefined()
    expect(await run(store.conversation.get("ok"))).not.toBeUndefined()
  })
})
