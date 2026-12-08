import { randomBytes } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { Deferred, Duration, Effect, Exit, Scope } from "effect"
import { Cli } from "@opencode/schema/cli"
import { listenLoopback } from "../oauth/loopback.js"
import type { StoreApi } from "./store.js"

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type Decision = "allow" | "deny" | "always"

export interface PendingPermission {
  id: string
  runId: string
  cli: Cli.CliName
  conversationId?: string
  tool: string
  title?: string
  preview: string
  createdAt: number
  expiresAt: number
}

export interface PermissionRequestInput {
  runId: string
  cli: Cli.CliName
  conversationId?: string
  tool: string
  title?: string
  input: unknown
}

export interface BrokerApi {
  readonly url: string
  readonly token: string
  readonly request: (input: PermissionRequestInput) => Effect.Effect<Decision>
  readonly list: () => Effect.Effect<PendingPermission[]>
  readonly decide: (id: string, decision: Decision) => Effect.Effect<boolean>
  readonly revokeRun: (runId: string) => Effect.Effect<void>
  readonly revokeAllow: (key: string) => Effect.Effect<void>
}

// ---------------------------------------------------------------------------
// Pure helpers — exported for unit testing
// ---------------------------------------------------------------------------

/** Derives a short human-readable preview string from a tool call's input object. */
export function derivePreview(tool: string, input: unknown): string {
  if (typeof input !== "object" || input === null) {
    return typeof input === "string" ? input.slice(0, 200) : ""
  }
  const rec = input as Record<string, unknown>
  if (["Bash", "run_command"].includes(tool)) {
    const v = rec.command ?? rec.cmd ?? rec.CommandLine
    if (typeof v === "string") return v.replace(/[\r\n]+/g, " ").slice(0, 200)
  }
  if (["Write", "Edit", "Read"].includes(tool)) {
    const v = rec.file_path ?? rec.path
    if (typeof v === "string") return v.replace(/[\r\n]+/g, " ").slice(0, 200)
  }
  if (tool === "WebFetch") {
    const v = rec.url
    if (typeof v === "string") return v.replace(/[\r\n]+/g, " ").slice(0, 200)
  }
  for (const v of Object.values(rec)) {
    if (typeof v === "string" && v.length > 0) return v.replace(/[\r\n]+/g, " ").slice(0, 200)
  }
  return ""
}

/**
 * Returns the logical allowlist key for a tool grant.
 * `-` in the conversation slot means no conversation has been assigned yet.
 */
export function allowKey(cli: string, conversationId: string | undefined, tool: string): string {
  return `${cli}:${conversationId ?? "-"}:${tool}`
}

// ---------------------------------------------------------------------------
// Internal record shape
// ---------------------------------------------------------------------------

interface Pending {
  meta: PendingPermission
  deferred: Deferred.Deferred<Decision>
}

// ---------------------------------------------------------------------------
// HTTP helpers (plain Node.js, no Effect — called from the sync handler)
// ---------------------------------------------------------------------------

function readBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve) => {
    let buf = ""
    let size = 0
    let settled = false
    req.setEncoding("utf8")
    req.on("data", (chunk: string) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        settled = true
        resolve(null)
      } else buf += chunk
    })
    req.on("end", () => {
      if (!settled) {
        settled = true
        resolve(buf)
      }
    })
    req.on("error", () => {
      if (!settled) {
        settled = true
        resolve(null)
      }
    })
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) })
  res.end(payload)
}

// ---------------------------------------------------------------------------
// createBroker
// ---------------------------------------------------------------------------

/**
 * Creates a loopback approval broker scoped to the caller's lifetime.
 * Closing the scope denies all pending requests and stops the HTTP listener.
 */
export function createBroker(options: {
  store: StoreApi
  ttlMs?: number
}): Effect.Effect<BrokerApi, never, Scope.Scope> {
  return Effect.gen(function* () {
    const ttlMs = options.ttlMs ?? 300_000
    const token = randomBytes(32).toString("base64url")
    const pending = new Map<string, Pending>()
    let idSeq = 0

    function nextId(): string {
      return "perm_" + (++idSeq).toString(36) + "_" + randomBytes(4).toString("hex")
    }

    // request() runs in a temporary Effect.runPromise per HTTP call.
    // Deferred.doneUnsafe below signals it synchronously across runtimes.
    const request = (input: PermissionRequestInput): Effect.Effect<Decision> =>
      Effect.gen(function* () {
        const key = allowKey(input.cli, input.conversationId, input.tool)
        const existing = yield* options.store.allow.get(key)
        if (existing) return "allow" as Decision

        const d = yield* Deferred.make<Decision>()
        const id = nextId()
        const now = Date.now()
        const meta: PendingPermission = {
          id,
          runId: input.runId,
          cli: input.cli,
          tool: input.tool,
          preview: derivePreview(input.tool, input.input),
          createdAt: now,
          expiresAt: now + ttlMs,
        }
        if (input.conversationId !== undefined) meta.conversationId = input.conversationId
        if (input.title !== undefined) meta.title = input.title

        pending.set(id, { meta, deferred: d })

        return yield* Effect.race(
          Deferred.await(d),
          Effect.sleep(Duration.millis(ttlMs)).pipe(Effect.as("deny" as Decision)),
        ).pipe(Effect.ensuring(Effect.sync(() => pending.delete(id))))
      })

    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      if (req.method !== "POST" || req.url !== "/permission") {
        sendJson(res, 404, { error: "not found" })
        return
      }
      if (req.headers["x-cli-bridge-token"] !== token) {
        sendJson(res, 401, { error: "unauthorized" })
        return
      }
      void readBody(req, 65536).then((raw) => {
        if (raw === null) {
          sendJson(res, 413, { error: "body too large" })
          return
        }
        let body: unknown
        try {
          body = JSON.parse(raw)
        } catch {
          sendJson(res, 400, { error: "invalid json" })
          return
        }
        if (typeof body !== "object" || body === null) {
          sendJson(res, 400, { error: "invalid body" })
          return
        }
        const b = body as Record<string, unknown>
        if (typeof b.tool !== "string" || typeof b.runId !== "string") {
          sendJson(res, 400, { error: "missing runId or tool" })
          return
        }
        const input: PermissionRequestInput = {
          runId: b.runId,
          cli: (b.cli === "agy" ? "agy" : "claude") as Cli.CliName,
          conversationId: typeof b.conversationId === "string" ? b.conversationId : undefined,
          tool: b.tool,
          title: typeof b.title === "string" ? b.title : undefined,
          input: b.input,
        }
        // Run request in a temporary runtime; Deferred.doneUnsafe in decide() signals it synchronously.
        Effect.runPromise(request(input)).then(
          (decision) => sendJson(res, 200, { decision }),
          () => sendJson(res, 500, { error: "internal error" }),
        )
      })
    }

    // orDie: if the port can't bind, the broker is unusable — surface as a defect.
    const { port } = yield* listenLoopback({ handler, port: 0 }).pipe(Effect.orDie)

    // On scope close: deny every pending request, then the listener finalizer stops the server.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const p of pending.values()) {
          Deferred.doneUnsafe(p.deferred, Exit.succeed("deny" as Decision))
        }
        pending.clear()
      }),
    )

    const url = `http://127.0.0.1:${port}`

    const decide = (id: string, decision: Decision): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const p = pending.get(id)
        if (!p) return false
        if (decision === "always") {
          const entry: Cli.AllowEntry = {
            key: allowKey(p.meta.cli, p.meta.conversationId, p.meta.tool),
            tool: p.meta.tool,
            addedAt: Date.now(),
            ...(p.meta.conversationId !== undefined ? { conversationId: p.meta.conversationId } : {}),
          }
          yield* options.store.allow.put(entry)
        }
        // Synchronous signal — works from any Effect runtime or sync context.
        Deferred.doneUnsafe(p.deferred, Exit.succeed(decision === "always" ? ("allow" as Decision) : decision))
        pending.delete(id)
        return true
      })

    const revokeRun = (runId: string): Effect.Effect<void> =>
      Effect.sync(() => {
        for (const [id, p] of pending.entries()) {
          if (p.meta.runId === runId) {
            Deferred.doneUnsafe(p.deferred, Exit.succeed("deny" as Decision))
            pending.delete(id)
          }
        }
      })

    return {
      url,
      token,
      request,
      list: () => Effect.sync(() => [...pending.values()].map((p) => ({ ...p.meta }))),
      decide,
      revokeRun,
      revokeAllow: (key: string) => options.store.allow.remove(key),
    }
  })
}
