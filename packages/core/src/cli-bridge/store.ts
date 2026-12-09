import { Effect, Option, Schema } from "effect"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import type { StorageEntry } from "@opencode/plugin/storage"
import { Cli } from "@opencode/schema/cli"
import { mapTurnStatus } from "./types.js"
import type { TurnRequest, TurnResult } from "./types.js"

// ---------------------------------------------------------------------------
// Storage port
// ---------------------------------------------------------------------------

/** The subset of a location's KV storage the CLI bridge needs; see `@opencode/plugin/effect/storage`. */
export type StoragePort = StorageDomain

// ---------------------------------------------------------------------------
// Key namespacing
// ---------------------------------------------------------------------------

export const KEY_CONV = "cli.conversation."
export const KEY_TRANSCRIPT = "cli.transcript."
export const KEY_ALLOW = "cli.allow."

export function convKey(id: string): string {
  return KEY_CONV + id
}
export function transcriptKey(id: string): string {
  return KEY_TRANSCRIPT + id
}
export function allowStorageKey(key: string): string {
  return KEY_ALLOW + key
}

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

const MAX_CONVERSATIONS = 200
const MAX_TURNS = 200
const MAX_FIELD_BYTES = 64 * 1024
const MAX_ERROR_CHARS = 300

// ---------------------------------------------------------------------------
// Internal storage schema for conversations (superset of wire Conversation)
// ---------------------------------------------------------------------------

const StoredConversation = Schema.Struct({
  cli: Cli.CliName,
  cwd: Schema.String,
  model: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  updatedAt: Schema.Number,
  lastStatus: Schema.optionalKey(Cli.LastStatus),
  lastError: Schema.optionalKey(Schema.String),
  lastCostUsd: Schema.optionalKey(Schema.Number),
})

type StoredConversation = typeof StoredConversation.Type

const decodeConversation = Schema.decodeUnknownOption(StoredConversation)
const encodeConversation = Schema.encodeSync(StoredConversation)
const decodeTurn = Schema.decodeUnknownOption(Cli.Turn)
const encodeTurn = Schema.encodeSync(Cli.Turn)
const decodeAllowEntry = Schema.decodeUnknownOption(Cli.AllowEntry)
const encodeAllowEntry = Schema.encodeSync(Cli.AllowEntry)

// ---------------------------------------------------------------------------
// Field helpers
// ---------------------------------------------------------------------------

function clipField(s: string): string {
  return s.length <= MAX_FIELD_BYTES ? s : s.slice(0, MAX_FIELD_BYTES)
}

function clipError(s: unknown): string | undefined {
  if (typeof s !== "string" || s.length === 0) return undefined
  return s.length > MAX_ERROR_CHARS ? s.slice(0, MAX_ERROR_CHARS) : s
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ConversationEntry {
  cli: Cli.CliName
  cwd: string
  model?: string
  sessionID?: string
  title?: string
  updatedAt: number
  lastStatus?: Cli.LastStatus
  lastError?: string
  lastCostUsd?: number
}

/** Builds a `ConversationEntry` from a completed turn result. */
export function entryFromTurnResult(
  req: Pick<TurnRequest, "cli" | "cwd" | "model">,
  result: Pick<TurnResult, "status" | "costUsd" | "error" | "model">,
  options?: { sessionID?: string; now?: number },
): ConversationEntry {
  const now = options?.now ?? Date.now()
  const entry: ConversationEntry = {
    cli: req.cli,
    cwd: req.cwd,
    updatedAt: now,
    lastStatus: mapTurnStatus(result.status),
  }
  const model = result.model ?? req.model
  if (typeof model === "string" && model.length > 0) entry.model = model
  if (typeof options?.sessionID === "string" && options.sessionID.length > 0) entry.sessionID = options.sessionID
  if (typeof result.costUsd === "number" && Number.isFinite(result.costUsd) && result.costUsd >= 0) {
    entry.lastCostUsd = result.costUsd
  }
  const err = clipError(result.error)
  if (err !== undefined) entry.lastError = err
  return entry
}

export interface StoreApi {
  /** Scan all stored keys and populate the in-memory index. Call once at startup. */
  load: Effect.Effect<void>
  conversation: {
    get: (id: string) => Effect.Effect<ConversationEntry | undefined>
    put: (id: string, entry: ConversationEntry) => Effect.Effect<void>
    remove: (id: string) => Effect.Effect<void>
    list: () => Effect.Effect<Array<{ id: string } & ConversationEntry>>
  }
  allow: {
    get: (key: string) => Effect.Effect<Cli.AllowEntry | undefined>
    put: (entry: Cli.AllowEntry) => Effect.Effect<void>
    remove: (key: string) => Effect.Effect<void>
    list: () => Effect.Effect<Cli.AllowEntry[]>
  }
  transcript: {
    append: (conversationId: string, turn: Cli.Turn) => Effect.Effect<void>
    read: (conversationId: string, limit?: number) => Effect.Effect<Cli.Turn[]>
  }
}

// ---------------------------------------------------------------------------
// createStore
// ---------------------------------------------------------------------------

/** Creates a store backed by the given port. Call `load()` once before other methods. */
export function createStore(port: StoragePort): StoreApi {
  // Closure-scoped (never module-level) in-memory indexes.
  const conversations = new Map<string, ConversationEntry>()
  const allowEntries = new Map<string, Cli.AllowEntry>()

  function scanAll(prefix: string): Effect.Effect<StorageEntry[]> {
    return Effect.gen(function* () {
      const all: StorageEntry[] = []
      let after: string | undefined
      while (true) {
        const page = yield* port.scan({ prefix, after, limit: 200 })
        all.push(...page.entries)
        if (!page.next) return all
        after = page.next
      }
    })
  }

  function evict(): Effect.Effect<void> {
    if (conversations.size <= MAX_CONVERSATIONS) return Effect.void
    const sorted = [...conversations.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    const toRemove = sorted.slice(0, sorted.length - MAX_CONVERSATIONS)
    return Effect.forEach(
      toRemove,
      ([id]) =>
        Effect.gen(function* () {
          yield* port.remove(convKey(id))
          yield* port.remove(transcriptKey(id))
          conversations.delete(id)
        }),
      { discard: true },
    )
  }

  return {
    load: Effect.gen(function* () {
      const convEntries = yield* scanAll(KEY_CONV)
      for (const { key, value } of convEntries) {
        const id = key.slice(KEY_CONV.length)
        const decoded = Option.getOrUndefined(decodeConversation(value))
        if (decoded !== undefined) {
          conversations.set(id, {
            cli: decoded.cli,
            cwd: decoded.cwd,
            updatedAt: decoded.updatedAt,
            ...(decoded.model !== undefined ? { model: decoded.model } : {}),
            ...(decoded.sessionID !== undefined ? { sessionID: decoded.sessionID } : {}),
            ...(decoded.title !== undefined ? { title: decoded.title } : {}),
            ...(decoded.lastStatus !== undefined ? { lastStatus: decoded.lastStatus } : {}),
            ...(decoded.lastError !== undefined ? { lastError: decoded.lastError } : {}),
            ...(decoded.lastCostUsd !== undefined ? { lastCostUsd: decoded.lastCostUsd } : {}),
          })
        }
      }

      const allowItems = yield* scanAll(KEY_ALLOW)
      for (const { value } of allowItems) {
        const decoded = Option.getOrUndefined(decodeAllowEntry(value))
        if (decoded !== undefined) allowEntries.set(decoded.key, decoded)
      }
    }),

    conversation: {
      get: (id: string) => Effect.sync(() => conversations.get(id)),

      put: (id: string, entry: ConversationEntry) =>
        Effect.gen(function* () {
          // SAFETY: StoredConversation fields are all JSON-serializable primitives.
          const encoded = encodeConversation({
            cli: entry.cli,
            cwd: entry.cwd,
            updatedAt: entry.updatedAt,
            ...(entry.model !== undefined ? { model: entry.model } : {}),
            ...(entry.sessionID !== undefined ? { sessionID: entry.sessionID } : {}),
            ...(entry.title !== undefined ? { title: entry.title } : {}),
            ...(entry.lastStatus !== undefined ? { lastStatus: entry.lastStatus } : {}),
            ...(entry.lastError !== undefined ? { lastError: clipError(entry.lastError) } : {}),
            ...(entry.lastCostUsd !== undefined ? { lastCostUsd: entry.lastCostUsd } : {}),
          }) as Schema.Json
          yield* port.set(convKey(id), encoded)
          conversations.set(id, entry)
          yield* evict()
        }),

      remove: (id: string) =>
        Effect.gen(function* () {
          yield* port.remove(convKey(id))
          conversations.delete(id)
        }),

      list: () =>
        Effect.sync(() =>
          [...conversations.entries()]
            .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
            .map(([id, entry]) => ({ id, ...entry })),
        ),
    },

    allow: {
      get: (key: string) => Effect.sync(() => allowEntries.get(key)),

      put: (entry: Cli.AllowEntry) =>
        Effect.gen(function* () {
          // SAFETY: AllowEntry fields are all JSON-serializable strings/numbers.
          yield* port.set(allowStorageKey(entry.key), encodeAllowEntry(entry) as Schema.Json)
          allowEntries.set(entry.key, entry)
        }),

      remove: (key: string) =>
        Effect.gen(function* () {
          yield* port.remove(allowStorageKey(key))
          allowEntries.delete(key)
        }),

      list: () => Effect.sync(() => [...allowEntries.values()]),
    },

    transcript: {
      append: (conversationId: string, turn: Cli.Turn) =>
        Effect.gen(function* () {
          const clipped: Cli.Turn = {
            ...turn,
            prompt: clipField(turn.prompt),
            answer: clipField(turn.answer),
          }
          const existing = yield* port.get(transcriptKey(conversationId))
          const prev: Cli.Turn[] = []
          if (Array.isArray(existing)) {
            for (const item of existing) {
              const decoded = Option.getOrUndefined(decodeTurn(item))
              if (decoded !== undefined) prev.push(decoded)
            }
          }
          const turns = [...prev, clipped].slice(-MAX_TURNS)
          // SAFETY: Array of encoded Turn objects (all primitives) is JSON-serializable.
          yield* port.set(transcriptKey(conversationId), turns.map((t) => encodeTurn(t)) as Schema.Json)
        }),

      read: (conversationId: string, limit = MAX_TURNS) =>
        Effect.gen(function* () {
          const raw = yield* port.get(transcriptKey(conversationId))
          if (!Array.isArray(raw)) return []
          const turns: Cli.Turn[] = []
          for (const item of raw) {
            const decoded = Option.getOrUndefined(decodeTurn(item))
            if (decoded !== undefined) turns.push(decoded)
          }
          return turns.slice(-Math.min(limit, MAX_TURNS))
        }),
    },
  }
}
