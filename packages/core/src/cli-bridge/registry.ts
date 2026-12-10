import { randomUUID } from "node:crypto"
import { Context, Deferred, Duration, Effect, Exit, Layer, Option, Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessHandle } from "effect/process/ChildProcessSpawner"
import { Cli } from "@opencode/schema/cli"
import { Environment } from "../environment/index.js"
import { getAdapter } from "./adapters.js"
import { createSplitter } from "./stream.js"
import { emptyAccumulator } from "./types.js"
import type { Accumulator, TurnRequest, TurnResult, TurnStatus } from "./types.js"

// ---------------------------------------------------------------------------
// Bounds (mirror of the reference turns.ts)
// ---------------------------------------------------------------------------

const MAX_TEXT = 200_000
const MAX_EVENTS = 500
const MAX_RAW_LINES = 50
const MAX_STDERR = 65_536
const MAX_FINISHED = 50
const STATUS_TEXT_TAIL = 4_000
const STDERR_TAIL = 2_000
const FORCE_KILL = Duration.seconds(5)
export const LIVE_INTERVAL_MS = 250

// ---------------------------------------------------------------------------
// Internal record shape
// ---------------------------------------------------------------------------

interface RunRecord {
  runId: string
  req: TurnRequest
  startedAt: number
  acc: Accumulator
  stderr: string
  exitCode: number | null
  settled: boolean
  state: "running" | TurnStatus
  result?: TurnResult
  originSessionID?: string
  mirrorSessionID?: string
  /** The title the run gave its mirror session, when it created it. */
  mirrorTitle?: string
  /** Runs once, when this run settles; set by the caller that started it. */
  onSettled?: (result: TurnResult) => Effect.Effect<void>
  /** Called each live-text tick while the run produces output; never fails the run. */
  onText?: (delta: string, answer: string) => Effect.Effect<void>
  scope: Scope.Closeable
  deferred: Deferred.Deferred<TurnResult>
  conversationId?: string
  handle?: ChildProcessHandle
}

// ---------------------------------------------------------------------------
// Pure helpers — exported so tests can cover them without spawning
// ---------------------------------------------------------------------------

/** Returns the last `max` characters of `text`, with an omission prefix if truncated. */
export function tailText(text: string, max: number): string {
  if (text.length <= max) return text
  return "… (" + (text.length - max) + " earlier characters omitted)\n" + text.slice(text.length - max)
}

/**
 * Returns the new delta and updated offset when `answer` has grown past `previous`,
 * or `undefined` when nothing new has arrived yet. Pure and side-effect-free.
 */
export function liveChunk(answer: string, previous: number): { delta: string; previous: number } | undefined {
  if (answer.length <= previous) return undefined
  return { delta: answer.slice(previous), previous: answer.length }
}

/** Builds a `Cli.RunSnapshot` from the current record state. */
export function buildSnapshot(record: RunRecord): Cli.RunSnapshot {
  const durationMs = record.settled
    ? (record.result?.durationMs ?? Date.now() - record.startedAt)
    : Date.now() - record.startedAt
  return {
    runId: record.runId,
    cli: record.req.cli,
    state: record.state,
    textTail: tailText(record.acc.answer, STATUS_TEXT_TAIL),
    answerChars: record.acc.answer.length,
    exitCode: record.exitCode,
    startedAt: record.startedAt,
    durationMs,
    eventCount: record.acc.events.length,
    stderrTail: tailText(record.stderr, STDERR_TAIL),
    conversationId: record.acc.conversationId ?? record.conversationId,
    ...(record.originSessionID !== undefined ? { originSessionID: record.originSessionID } : {}),
    ...(record.mirrorSessionID !== undefined ? { mirrorSessionID: record.mirrorSessionID } : {}),
    ...(record.mirrorTitle !== undefined ? { mirrorTitle: record.mirrorTitle } : {}),
    usage: record.acc.usage,
    costUsd: record.acc.costUsd,
    error: record.result?.error ?? record.acc.error,
    notes: record.acc.notes.length > 0 ? [...record.acc.notes] : undefined,
  }
}

/** Evicts oldest finished runs down to `max`, mutating `records` in place. */
export function evictFinished(records: Map<string, RunRecord>, max: number): void {
  const finished: [string, RunRecord][] = []
  for (const pair of records) {
    if (pair[1].settled) finished.push(pair)
  }
  if (finished.length <= max) return
  finished.sort((a, b) => a[1].startedAt - b[1].startedAt)
  for (const [id] of finished.slice(0, finished.length - max)) {
    records.delete(id)
  }
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

/**
 * Environment of a child whose tool approvals go through the loopback broker.
 * The names are the contract with the embedded MCP shim (`permission-mcp.ts`),
 * which reads them once at startup: changing one here without changing it there
 * makes every approval arrive with an empty broker url and fail closed.
 */
export function approvalEnv(
  approvals: NonNullable<TurnRequest["approvals"]>,
  runId: string,
  conversationId: string | undefined,
): Record<string, string> {
  return {
    CLI_BRIDGE_PERM_URL: approvals.url,
    CLI_BRIDGE_PERM_TOKEN: approvals.token,
    CLI_BRIDGE_RUN_ID: runId,
    CLI_BRIDGE_CONV_ID: conversationId ?? "",
  }
}

export interface StartOptions {
  wait?: boolean
  /** Runs when this run settles, whatever `wait` says. */
  onSettled?: (result: TurnResult) => Effect.Effect<void>
  /** Called ~4×/s while the run produces output; a delta of new text and the full answer so far. Never fails the run. */
  onText?: (delta: string, answer: string) => Effect.Effect<void>
  /** The session that launched the run: it receives the completion notice and shows the live run strip. */
  originSessionID?: string
  /** The session that mirrors this turn, so the client can open it; absent when the turn has no mirror. */
  mirrorSessionID?: string
  /** The title this run gave that mirror session, when it created it. */
  mirrorTitle?: string
}

export interface StartResult {
  runId: string
  result?: TurnResult
}

export interface LogsResult {
  events: string[]
  count: number
  omitted: number
}

export interface CloseResult {
  runId: string
  state: "running" | TurnStatus
}

export interface RunsService {
  readonly start: (req: TurnRequest, options?: StartOptions) => Effect.Effect<StartResult>
  readonly status: (runId: string) => Effect.Effect<Cli.RunSnapshot | undefined>
  readonly logs: (runId: string, tail: number) => Effect.Effect<LogsResult | undefined>
  readonly close: (runId: string, kill?: boolean) => Effect.Effect<CloseResult | undefined>
  readonly snapshots: () => Effect.Effect<Cli.RunSnapshot[]>
}

export class Runs extends Context.Service<Runs, RunsService>()("CliBridge.Runs") {}

// ---------------------------------------------------------------------------
// Settlement (synchronous — safe to call within Effect context)
// ---------------------------------------------------------------------------

function doSettle(record: RunRecord, status: TurnStatus, extraError?: string): TurnResult {
  // Idempotent: racing paths (stdout-close, timeout, kill) may all attempt to settle.
  if (record.settled) return record.result! // SAFETY: result is set together with settled.
  record.settled = true
  record.state = status

  if (record.acc.answer.length > MAX_TEXT) {
    record.acc.answer = record.acc.answer.slice(0, MAX_TEXT)
    record.acc.notes.push("text truncated")
  }
  if (record.acc.events.length > MAX_EVENTS) {
    record.acc.events = record.acc.events.slice(record.acc.events.length - MAX_EVENTS)
  }
  if (record.acc.rawLines.length > MAX_RAW_LINES) {
    record.acc.rawLines = record.acc.rawLines.slice(record.acc.rawLines.length - MAX_RAW_LINES)
  }

  const text = record.acc.answer.length > 0 ? record.acc.answer : record.acc.notes.join("; ")
  const result: TurnResult = {
    runId: record.runId,
    cli: record.req.cli,
    status,
    text,
    durationMs: Date.now() - record.startedAt,
    exitCode: record.exitCode,
  }

  const conversationId = record.acc.conversationId ?? record.conversationId
  if (conversationId !== undefined) result.conversationId = conversationId
  if (record.acc.model !== undefined) result.model = record.acc.model
  if (record.acc.usage !== undefined) result.usage = record.acc.usage
  if (record.acc.costUsd !== undefined) result.costUsd = record.acc.costUsd

  let error = extraError ?? record.acc.error
  if (status === "error" && !error) {
    error = tailText(record.stderr, 500) || `exited with code ${record.exitCode}`
  }
  if (error) result.error = error
  if (record.acc.notes.length > 0) result.notes = [...record.acc.notes]

  record.result = result
  Deferred.doneUnsafe(record.deferred, Exit.succeed(result))
  return result
}

// ---------------------------------------------------------------------------
// Run Effect — spawns child and processes its streams
// ---------------------------------------------------------------------------

function makeRunEffect(environment: Environment.Interface, record: RunRecord, terminate: () => Effect.Effect<void>) {
  return Effect.gen(function* () {
    const adapter = getAdapter(record.req.cli)
    if (!adapter) {
      const result = doSettle(record, "error", `unknown cli: ${record.req.cli}`)
      if (record.onSettled !== undefined) yield* record.onSettled(result)
      return
    }

    const prepared = adapter.prepare(
      record.req,
      record.req.approvals === undefined
        ? undefined
        : { permissionMcp: { configPath: record.req.approvals.mcpConfigPath } },
    )
    if (prepared.conversationId !== undefined) record.conversationId = prepared.conversationId

    // The approval shim reads these four variables; they name the broker and the
    // run whose pending request it raises. Only a turn routed through the shim
    // gets them: a full-access turn has no broker to talk to.
    const approvals = record.req.approvals
    const env = approvals === undefined ? undefined : approvalEnv(approvals, record.runId, record.conversationId)

    const stdinOpt =
      prepared.stdin !== null
        ? ({ stream: Stream.encodeText(Stream.make(prepared.stdin)), endOnDone: true } as const)
        : ("ignore" as const)

    const spawnExit = yield* Effect.exit(
      environment.spawner.spawn(
        ChildProcess.make(adapter.bin, prepared.args, {
          ...(env === undefined ? {} : { env }),
          cwd: record.req.cwd,
          extendEnv: true,
          stdin: stdinOpt,
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: FORCE_KILL,
        }),
      ),
    )
    if (Exit.isFailure(spawnExit)) {
      const result = doSettle(record, "error", "failed to spawn process")
      if (record.onSettled !== undefined) yield* record.onSettled(result)
      return
    }
    const handle = spawnExit.value
    record.handle = handle

    // Drain stderr into a bounded tail — never blocks; keeps pipe from filling.
    yield* Effect.forkScoped(
      Stream.runForEach(handle.stderr, (chunk) =>
        Effect.sync(() => {
          record.stderr += new TextDecoder().decode(chunk)
          if (record.stderr.length > MAX_STDERR) {
            record.stderr = record.stderr.slice(record.stderr.length - MAX_STDERR)
          }
        }),
      ).pipe(Effect.ignore),
    )

    const doneSig = yield* Deferred.make<void>()
    const splitter = createSplitter((line) => {
      adapter.parseLine(line, record.acc)
      if (record.acc.events.length > MAX_EVENTS) {
        record.acc.events = record.acc.events.slice(record.acc.events.length - MAX_EVENTS)
      }
      if (record.acc.rawLines.length > MAX_RAW_LINES) {
        record.acc.rawLines = record.acc.rawLines.slice(record.acc.rawLines.length - MAX_RAW_LINES)
      }
    })

    yield* Effect.forkScoped(
      Stream.runForEach(handle.stdout, (chunk) => Effect.sync(() => splitter.deliver(chunk))).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            splitter.flush()
            // Best-effort exit code read; if the process is already gone, default to null.
            const codeExit = yield* Effect.exit(Effect.timeoutOption(handle.exitCode, Duration.millis(500)))
            if (Exit.isSuccess(codeExit)) {
              record.exitCode = Option.match(codeExit.value, { onNone: () => null, onSome: (c) => c })
            }
            Deferred.doneUnsafe(doneSig, Exit.void)
          }),
        ),
        Effect.ignore,
      ),
    )

    const raced = yield* Effect.race(
      Deferred.await(doneSig).pipe(Effect.as("stdout" as const)),
      Effect.sleep(Duration.millis(record.req.timeoutMs)).pipe(Effect.as("timeout" as const)),
    )

    if (!record.settled) {
      if (raced === "timeout") {
        const result = doSettle(record, "timeout", `timed out after ${record.req.timeoutMs} ms`)
        if (record.onSettled !== undefined) yield* record.onSettled(result)
        // A timed-out child is still alive: closing the run scope sends SIGTERM and
        // escalates to SIGKILL after `FORCE_KILL`, like the reference `escalate`.
        yield* terminate()
      } else {
        const status: TurnStatus = record.acc.done && !record.acc.error ? "completed" : "error"
        const result = doSettle(record, status)
        if (record.onSettled !== undefined) yield* record.onSettled(result)
        if (status === "error") yield* terminate()
      }
    }
  })
}

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

/** Creates the registry layer. A run is observed through the `onSettled` given to its `start`. */
export function makeLayer(): Layer.Layer<Runs, never, Environment.Service> {
  return Layer.effect(
    Runs,
    Effect.gen(function* () {
      const environment = yield* Environment.Service
      const registryScope = yield* Scope.Scope
      // Closure-scoped records map — never module-level.
      const records = new Map<string, RunRecord>()

      // Closes a run scope off the run's own fiber: the scope finalizers stop the child
      // (SIGTERM, then SIGKILL after `FORCE_KILL`) and release the stream fibers.
      const terminate = (record: RunRecord): Effect.Effect<void> =>
        Scope.close(record.scope, Exit.void).pipe(
          Effect.ignore,
          Effect.forkIn(registryScope, { startImmediately: true }),
          Effect.asVoid,
        )

      const start: RunsService["start"] = (req, options) =>
        Effect.gen(function* () {
          const runId = "run_" + randomUUID().slice(0, 8)
          const deferred = yield* Deferred.make<TurnResult>()
          const runScope = yield* Scope.fork(registryScope, "sequential")
          // Interrupt any in-flight wait when the run scope closes (layer shutdown or kill).
          yield* Scope.addFinalizer(runScope, Deferred.interrupt(deferred))
          const record: RunRecord = {
            runId,
            req,
            startedAt: Date.now(),
            acc: emptyAccumulator(),
            stderr: "",
            exitCode: null,
            settled: false,
            state: "running",
            scope: runScope,
            deferred,
            ...(options?.onSettled !== undefined ? { onSettled: options.onSettled } : {}),
            ...(options?.onText !== undefined ? { onText: options.onText } : {}),
            ...(options?.originSessionID !== undefined ? { originSessionID: options.originSessionID } : {}),
            ...(options?.mirrorSessionID !== undefined ? { mirrorSessionID: options.mirrorSessionID } : {}),
            ...(options?.mirrorTitle !== undefined ? { mirrorTitle: options.mirrorTitle } : {}),
          }
          records.set(runId, record)
          evictFinished(records, MAX_FINISHED)

          yield* makeRunEffect(environment, record, () => terminate(record)).pipe(
            Scope.provide(runScope),
            Effect.forkIn(runScope, { startImmediately: true }),
          )

          if (record.onText !== undefined) {
            const onTextCb = record.onText
            yield* Effect.gen(function* () {
              let previous = 0
              while (!record.settled) {
                yield* Effect.sleep(Duration.millis(LIVE_INTERVAL_MS))
                const chunk = liveChunk(record.acc.answer, previous)
                if (chunk !== undefined) {
                  previous = chunk.previous
                  yield* onTextCb(chunk.delta, record.acc.answer).pipe(
                    Effect.catchCause((cause) => Effect.logDebug("cli-bridge: live text callback failed", { cause })),
                  )
                }
              }
            }).pipe(Effect.forkIn(runScope, { startImmediately: true }))
          }

          if (options?.wait) {
            const result = yield* Deferred.await(deferred)
            return { runId, result }
          }
          return { runId }
        })

      const status: RunsService["status"] = (runId) =>
        Effect.sync(() => {
          const record = records.get(runId)
          return record ? buildSnapshot(record) : undefined
        })

      const logs: RunsService["logs"] = (runId, tail) =>
        Effect.sync(() => {
          const record = records.get(runId)
          if (!record) return undefined
          const clamped = Math.max(1, Math.min(500, Number.isFinite(tail) ? Math.floor(tail) : 1))
          const all = record.acc.events
          const slice = all.slice(-clamped)
          const events = slice.map((ev) => {
            try {
              return (JSON.stringify(ev) ?? String(ev)).slice(0, 2000)
            } catch {
              return String(ev).slice(0, 2000)
            }
          })
          return { events, count: events.length, omitted: Math.max(0, all.length - events.length) }
        })

      const close: RunsService["close"] = (runId, kill = false) =>
        Effect.gen(function* () {
          const record = records.get(runId)
          if (!record) return undefined
          if (kill && !record.settled) {
            const result = doSettle(record, "killed", "killed on request")
            if (record.onSettled !== undefined) yield* record.onSettled(result)
            yield* terminate(record)
          }
          return { runId: record.runId, state: record.state }
        })

      const snapshots: RunsService["snapshots"] = () => Effect.sync(() => [...records.values()].map(buildSnapshot))

      return Runs.of({ start, status, logs, close, snapshots })
    }),
  )
}
