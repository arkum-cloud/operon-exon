export * as CliBridgePlugin from "./cli.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Cli } from "@opencode/schema/cli"
import { optional } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import type { Context as ToolContext, Result as ToolResult } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Context, Duration, Effect, Exit, Layer, Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { Money } from "@opencode/schema/money"
import { ChildProcess } from "effect/process"
import { statSync } from "node:fs"
import path from "node:path"
import { Bus } from "../bus.js"
import { ADAPTERS, getAdapter } from "../cli-bridge/adapters.js"
import { formatRunning, formatResult, formatStatus as fmtStatusStr } from "../cli-bridge/format.js"
import { mirrorTitle, turnFooter, turnOpenText } from "../cli-bridge/mirror.js"
import { buildNotice, createDeduper, shouldNotify } from "../cli-bridge/notify.js"
import type { NoticeInput } from "../cli-bridge/notify.js"
import { createBroker } from "../cli-bridge/permissions.js"
import type { PendingPermission } from "../cli-bridge/permissions.js"
import { ensureMcpConfig, ensurePermissionMcp } from "../cli-bridge/permission-mcp.js"
import { makeLayer, Runs } from "../cli-bridge/registry.js"
import { createStore, entryFromTurnResult } from "../cli-bridge/store.js"
import type { ConversationEntry } from "../cli-bridge/store.js"
import { mapTurnStatus } from "../cli-bridge/types.js"
import type { CliName, Permission, TurnRequest, TurnResult } from "../cli-bridge/types.js"
import { SessionEvent } from "../session/event.js"
import { LiveText } from "../session/runner/live-text.js"

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

export const TIMEOUT_DEFAULT_MS = 600_000
export const TIMEOUT_MIN_MS = 1_000
export const TIMEOUT_MAX_MS = 1_800_000
const TAIL_DEFAULT = 50
const TAIL_MAX = 500
const MAX_CONTENT = 200_000
const SUMMARY_MAX = 240
const DEDUPER_MAX = 200

const CLI_ORDER: readonly CliName[] = ["claude", "agy"]

// ---------------------------------------------------------------------------
// Pure helpers — exported so the tests cover them without a server
// ---------------------------------------------------------------------------

/** What a turn can be asked for, as typed by a tool call or an RPC client. */
export interface TurnInput {
  cli?: string
  prompt?: string
  cwd?: string
  model?: string
  permission?: string
  conversationId?: string
  timeoutMs?: number
  maxBudgetUsd?: number
  wait?: boolean
  mirror?: boolean
  parentSessionID?: Session.ID
}

/** Clamps a requested turn timeout into the range the bridge accepts. */
export function clampTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return TIMEOUT_DEFAULT_MS
  return Math.max(TIMEOUT_MIN_MS, Math.min(TIMEOUT_MAX_MS, Math.floor(value)))
}

/** Clamps a requested event tail length into the range the bridge accepts. */
export function clampTail(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return TAIL_DEFAULT
  return Math.max(1, Math.min(TAIL_MAX, Math.floor(value)))
}

/** Resolves the working directory of a turn, defaulting to the server's location. */
export function resolveCwd(value: string | undefined, fallback: string): { cwd: string } | { error: string } {
  const cwd = value !== undefined && value.length > 0 ? value : fallback
  try {
    if (statSync(cwd).isDirectory()) return { cwd }
  } catch {
    // A missing path is not a directory either; report it below.
  }
  return { error: `cwd is not a directory: ${cwd}` }
}

function parsePermission(value: string | undefined): Permission | undefined {
  return value === "safe" || value === "edits" || value === "full" ? value : undefined
}

/** Validates a turn request and fills its defaults. `cwd` must already be a directory. */
export function buildTurnRequest(input: TurnInput, cwd: string): { error: string } | { req: TurnRequest } {
  const adapter = input.cli === undefined ? undefined : getAdapter(input.cli)
  if (adapter === undefined) return { error: `unknown cli: ${input.cli ?? ""}; known: claude, agy` }
  if (input.prompt === undefined || input.prompt.length === 0) return { error: "prompt must be a non-empty string" }
  const permission = parsePermission(input.permission)
  if (input.permission !== undefined && permission === undefined) {
    return { error: "permission must be safe, edits or full" }
  }

  const req: TurnRequest = {
    cli: adapter.name,
    prompt: input.prompt,
    cwd,
    permission: permission ?? "edits",
    timeoutMs: clampTimeout(input.timeoutMs),
  }
  if (input.model !== undefined && input.model.length > 0) req.model = input.model
  if (input.conversationId !== undefined && input.conversationId.length > 0) {
    req.conversationId = input.conversationId
  }
  if (typeof input.maxBudgetUsd === "number" && Number.isFinite(input.maxBudgetUsd)) {
    req.maxBudgetUsd = input.maxBudgetUsd
  }
  return { req }
}

/** Flattens a run snapshot into the shape a model reads from `cli_status`. */
export function formatStatus(snapshot: Cli.RunSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = { runId: snapshot.runId, cli: snapshot.cli, state: snapshot.state }
  if (snapshot.conversationId !== undefined) out.conversationId = snapshot.conversationId
  out.textTail = snapshot.textTail
  out.answerChars = snapshot.answerChars
  if (snapshot.usage !== undefined) out.usage = snapshot.usage
  if (snapshot.costUsd !== undefined) out.costUsd = snapshot.costUsd
  if (snapshot.error !== undefined) out.error = snapshot.error
  out.exitCode = snapshot.exitCode
  out.durationMs = snapshot.durationMs
  out.eventCount = snapshot.eventCount
  out.stderrTail = snapshot.stderrTail
  if (snapshot.notes !== undefined && snapshot.notes.length > 0) out.notes = snapshot.notes
  return out
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… (truncated, ${text.length - max} more characters)`
}

function firstLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return clip(trimmed, 200)
  }
  return undefined
}

function lastLine(text: string, max: number): string | undefined {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const collapsed = lines[i].replace(/\s+/g, " ").trim()
    if (collapsed.length === 0) continue
    if (collapsed.length <= max) return collapsed
    return "…" + collapsed.slice(collapsed.length - (max - 1))
  }
  return undefined
}

function toConversation(entry: { id: string } & ConversationEntry): Cli.Conversation {
  // A turn run without a model really used the CLI's default, so the row can name it instead of a dash.
  const model = entry.model ?? ADAPTERS[entry.cli]?.defaultModel
  return {
    conversationId: entry.id,
    cli: entry.cli,
    cwd: entry.cwd,
    updatedAt: entry.updatedAt,
    ...(model !== undefined ? { model } : {}),
    ...(entry.sessionID !== undefined ? { sessionID: entry.sessionID } : {}),
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    ...(entry.lastStatus !== undefined ? { lastStatus: entry.lastStatus } : {}),
    ...(entry.lastCostUsd !== undefined ? { lastCostUsd: entry.lastCostUsd } : {}),
    ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
  }
}

function summarize(pending: PendingPermission): string {
  if (pending.title === undefined || pending.title.length === 0) return clip(pending.preview, SUMMARY_MAX)
  if (pending.preview.length === 0) return clip(pending.title, SUMMARY_MAX)
  return clip(`${pending.title} · ${pending.preview}`, SUMMARY_MAX)
}

function toApproval(pending: PendingPermission): Cli.Approval {
  return {
    id: pending.id,
    runId: pending.runId,
    tool: pending.tool,
    summary: summarize(pending),
    createdAt: pending.createdAt,
    expiresAt: pending.expiresAt,
    ...(pending.conversationId !== undefined ? { conversationId: pending.conversationId } : {}),
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Runs headless turns in the external `claude` and `agy` CLIs inside the calling directory, and mirrors each turn
 * into an OpenCode session so a person can watch the work from the session tree.
 *
 * Runs live in memory and are lost on restart; conversations, transcripts and always-allow grants are stored.
 * Tool approvals of a non-`full` claude turn go through a loopback broker that the panel answers.
 */
export const Plugin = define({
  id: "opencode.cli-bridge",
  effect: Effect.fn("CliBridgePlugin")(function* (ctx) {
    const processes = yield* AppProcess.Service
    const bus = yield* Bus.Service

    const store = createStore(ctx.storage)
    yield* store.load

    const broker = yield* createBroker({ store })

    // The approval shim is a CommonJS file the child CLI runs; it is written next to the
    // MCP config once per state directory. A failure only costs approvals: a turn then
    // runs with the plain permission mode instead of asking for each call.
    const stateDir = path.join(Global.Path.state, "cli-bridge")
    const mcpConfigPath = yield* Effect.sync(() => {
      try {
        const scriptPath = ensurePermissionMcp(stateDir)
        return ensureMcpConfig(stateDir, scriptPath, process.execPath)
      } catch {
        return undefined
      }
    })

    const layer = yield* Layer.build(makeLayer())
    const runs = Context.get(layer, Runs)

    // Filled once the RPC contract is registered, which needs the registry above. Every tool call and every
    // client request happens after this effect completes, so the binding is never read before it is assigned.
    let publishChanged: Effect.Effect<void> = Effect.void

    const deduper = createDeduper(DEDUPER_MAX)

    type Mirror = {
      req: TurnRequest
      sessionID?: Session.ID
      /** The title given to the mirror session, set only when this turn created it. */
      title?: string
      /** The session that started the turn: it gets the completion notice and the run's origin. */
      originID?: Session.ID
      notify: boolean
      /** Live assistant turn opened on the mirror session; set only when mirror + model are both known. */
      turn?: { id: SessionMessage.ID; sessionID: Session.ID }
    }

    // One failed settle step must not cancel the others: a mirror message is a convenience,
    // a stored transcript is what the next turn resumes from.
    const step =
      (name: string) =>
      <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.catchCause((cause) => Effect.logWarning("cli-bridge: settle step failed", { step: name, cause })),
          Effect.asVoid,
        )

    // The mirror session never runs a turn of its own, so a queued or steered inbox item would never be promoted and
    // its page would stay empty. The synthetic event is appended straight to the transcript instead: visible at once,
    // and it starts nothing.
    const say = (sessionID: Session.ID, text: string, description: string) =>
      bus.publish(SessionEvent.Synthetic, { sessionID, text, description })

    const liveSessionID = (value: string | undefined): Effect.Effect<Session.ID | undefined> =>
      Effect.gen(function* () {
        if (value === undefined || !value.startsWith("ses")) return undefined
        // SAFETY: the only values stored under `sessionID` are session ids, and the prefix is checked above.
        const sessionID = value as Session.ID
        const existing = yield* Effect.exit(ctx.session.get({ sessionID }))
        return Exit.isSuccess(existing) ? sessionID : undefined
      })

    const persist = Effect.fn("CliBridgePlugin.persist")(function* (result: TurnResult, mirror: Mirror) {
      if (result.conversationId === undefined) return
      const existing = yield* store.conversation.get(result.conversationId)
      const entry = entryFromTurnResult(
        mirror.req,
        result,
        mirror.sessionID === undefined ? {} : { sessionID: mirror.sessionID },
      )
      entry.title = existing?.title ?? mirrorTitle(mirror.req.cli, mirror.req.prompt)
      yield* store.conversation.put(result.conversationId, entry)
    })

    const record = Effect.fn("CliBridgePlugin.record")(function* (result: TurnResult, mirror: Mirror) {
      if (result.conversationId === undefined || result.text.length === 0) return
      const turn: Cli.Turn = {
        at: Date.now(),
        prompt: mirror.req.prompt,
        answer: result.text,
        status: mapTurnStatus(result.status),
        ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      }
      yield* store.transcript.append(result.conversationId, turn)
    })

    const notifyLaunch = (sessionID: Session.ID, result: TurnResult) =>
      Effect.gen(function* () {
        if (!deduper.mark(result.runId)) return
        const notice: NoticeInput = {
          runId: result.runId,
          cli: result.cli,
          status: result.status,
          durationMs: result.durationMs,
          answerChars: result.text.length,
        }
        if (result.costUsd !== undefined) notice.costUsd = result.costUsd
        if (result.conversationId !== undefined) notice.conversationId = result.conversationId
        if (result.error !== undefined) notice.error = result.error
        // Session.synthetic calls execution.wake unless resume === false, so the default wakes the caller.
        // The default `steer` delivery is deliberate: the inbox promotes a steer at the next boundary, while a
        // queued prompt waits for an idle boundary with no steer ahead of it and can sit undelivered for a whole
        // working turn. A non-empty description makes the timeline render it as a notice instead of a user bubble
        // (isNotice in packages/session-ui/src/timeline-next/projection.ts), so it needs no composer special case.
        yield* ctx.session.synthetic({
          sessionID,
          text: buildNotice(notice),
          description: "cli-bridge",
        })
      })

    const finish = Effect.fn("CliBridgePlugin.finish")(function* (result: TurnResult, mirror: Mirror) {
      yield* persist(result, mirror).pipe(step("persist"))
      yield* record(result, mirror).pipe(step("transcript"))
      const turn = mirror.turn
      if (turn !== undefined) {
        const text = result.text.length > 0 ? result.text : (result.notes ?? []).join("; ")
        const usage = result.usage ?? {}
        yield* bus
          .publish(SessionEvent.Text.Ended, {
            sessionID: turn.sessionID,
            assistantMessageID: turn.id,
            ordinal: 0,
            text,
          })
          .pipe(step("live text ended"))
        LiveText.clear(turn.id)
        yield* bus
          .publish(SessionEvent.Step.Ended, {
            sessionID: turn.sessionID,
            assistantMessageID: turn.id,
            finish: "stop",
            cost: Money.USD.make(result.costUsd ?? 0),
            tokens: {
              input: usage["input_tokens"] ?? 0,
              output: usage["output_tokens"] ?? 0,
              reasoning: 0,
              cache: {
                read: usage["cache_read_input_tokens"] ?? 0,
                write: usage["cache_creation_input_tokens"] ?? 0,
              },
            },
          })
          .pipe(step("live step ended"))
      }
      if (mirror.sessionID !== undefined) {
        yield* say(mirror.sessionID, turnFooter(result), "cli-bridge result").pipe(step("mirror"))
      }
      yield* broker.revokeRun(result.runId).pipe(step("revoke"))
      if (mirror.notify && mirror.originID !== undefined && shouldNotify(result.status)) {
        yield* notifyLaunch(mirror.originID, result).pipe(step("notify"))
      }
      yield* publishChanged.pipe(step("publish"))
    })

    const openMirror = Effect.fn("CliBridgePlugin.openMirror")(function* (
      input: TurnInput,
      req: TurnRequest,
      originID: Session.ID,
    ) {
      const mirror: Mirror = { req, originID, notify: input.wait !== true }
      if (input.mirror === false) return mirror

      const stored =
        req.conversationId === undefined
          ? undefined
          : yield* store.conversation.get(req.conversationId).pipe(Effect.map((entry) => entry?.sessionID))
      let sessionID = yield* liveSessionID(stored)
      if (sessionID === undefined) {
        // The mirror is a conversation of its own, not a subagent: it is created without `parentID`, because the app
        // opens any session that has a parent at its root, which would make the mirror's page unreachable. The caller
        // stays in the metadata for the tree and for the notice.
        const created = yield* Effect.exit(
          ctx.session.create({
            title: mirrorTitle(req.cli, req.prompt),
            metadata: { cliBridge: { cli: req.cli, cwd: req.cwd, originSessionID: originID } },
          }),
        )
        if (Exit.isSuccess(created)) {
          sessionID = created.value.id
          mirror.title = mirrorTitle(req.cli, req.prompt)
        }
      }
      if (sessionID === undefined) return mirror
      mirror.sessionID = sessionID
      yield* say(sessionID, turnOpenText(req.cli, req.prompt, req.cwd, req.model), "cli-bridge turn").pipe(
        step("mirror open"),
      )
      return mirror
    })

    const withApprovals = (req: TurnRequest): TurnRequest => {
      // `full` leaves the CLI nothing to ask, and without the shim config there is nothing to route to.
      if (req.permission !== "full" && mcpConfigPath !== undefined) {
        req.approvals = { url: broker.url, token: broker.token, mcpConfigPath }
      }
      return req
    }

    const launch = (input: TurnInput, context: ToolContext): Effect.Effect<ToolResult, ToolFailure> =>
      Effect.gen(function* () {
        const resolved = resolveCwd(input.cwd, ctx.location.directory)
        if ("error" in resolved) return yield* new ToolFailure({ message: resolved.error })
        const built = buildTurnRequest(input, resolved.cwd)
        if ("error" in built) return yield* new ToolFailure({ message: built.error })

        const req = withApprovals(built.req)
        const mirror = yield* openMirror(input, req, input.parentSessionID ?? context.sessionID)

        // Open a live assistant turn on the mirror session when both the mirror and the caller's model are known.
        const callerSession = yield* Effect.exit(ctx.session.get({ sessionID: context.sessionID }))
        const callerModel = Exit.isSuccess(callerSession) ? callerSession.value.model : undefined
        const mirrorSessionID = mirror.sessionID
        if (mirrorSessionID !== undefined && callerModel !== undefined) {
          const msgID = SessionMessage.ID.create()
          const opened = yield* bus
            .publish(SessionEvent.Step.Started, {
              sessionID: mirrorSessionID,
              assistantMessageID: msgID,
              agent: context.agent,
              model: callerModel,
              started: Date.now(),
            })
            .pipe(
              Effect.flatMap(() =>
                bus.publish(SessionEvent.Text.Started, {
                  sessionID: mirrorSessionID,
                  assistantMessageID: msgID,
                  ordinal: 0,
                }),
              ),
              Effect.as({ id: msgID, sessionID: mirrorSessionID } as const),
              Effect.catchCause((cause) =>
                Effect.logWarning("cli-bridge: open live turn failed", { cause }).pipe(Effect.as(undefined)),
              ),
            )
          if (opened !== undefined) {
            // Deltas are only published, never persisted, so the mirror's text part stays empty on disk.
            // The session runner overlays the text streamed so far onto message reads; a mirror turn has to
            // do the same, otherwise a client opening it mid-turn sees nothing until `Text.Ended`.
            LiveText.set(msgID, "")
            mirror.turn = opened
          }
        }

        const onText = (delta: string, answer: string): Effect.Effect<void> =>
          Effect.gen(function* () {
            yield* publishChanged.pipe(step("live changed"))
            const turn = mirror.turn
            if (turn !== undefined) {
              LiveText.set(turn.id, answer)
              yield* bus
                .publish(SessionEvent.Text.Delta, {
                  sessionID: turn.sessionID,
                  assistantMessageID: turn.id,
                  ordinal: 0,
                  delta,
                })
                .pipe(step("live delta"))
            }
            if (input.wait === true) {
              yield* context
                .progress({ liveTail: lastLine(answer, 160), answerChars: answer.length })
                .pipe(step("live progress"))
            }
          })

        if (input.wait === true) {
          // The registry signals the deferred inside `settle`, before the settle hook finishes; awaiting the
          // hook here is what makes the conversation readable by the very next tool call.
          const started = yield* runs.start(req, {
            wait: true,
            onText,
            originSessionID: mirror.originID,
            mirrorSessionID: mirror.sessionID,
            mirrorTitle: mirror.title,
          })
          if (started.result === undefined) {
            return yield* new ToolFailure({ message: "the turn settled without a result" })
          }
          yield* finish(started.result, mirror)
          return { content: clip(formatResult(started.result), MAX_CONTENT) }
        }

        const started = yield* runs.start(req, {
          onSettled: (result) => finish(result, mirror),
          onText,
          originSessionID: mirror.originID,
          mirrorSessionID: mirror.sessionID,
          mirrorTitle: mirror.title,
        })
        yield* publishChanged
        // `wait:false` answers at once: the result arrives through the mirror and the notice.
        const content = formatRunning({ runId: started.runId, cli: req.cli, conversationId: req.conversationId })
        return { content: clip(content, MAX_CONTENT) }
      })

    const probe = (bin: string): Effect.Effect<{ available: boolean; version?: string }> =>
      processes.run(ChildProcess.make(bin, ["--version"], { stdin: "ignore" }), { timeout: Duration.seconds(3) }).pipe(
        Effect.map((run) => {
          const version = firstLine(run.stdout.toString("utf8")) ?? firstLine(run.stderr.toString("utf8"))
          const available = run.exitCode === 0
          return available && version !== undefined ? { available, version } : { available }
        }),
        Effect.catchCause(() => Effect.succeed({ available: false })),
      )

    const rpc = yield* ctx.rpc
      .register(Cli.Definition, {
        runs: () => runs.snapshots(),

        conversations: () => store.conversation.list().pipe(Effect.map((entries) => entries.map(toConversation))),

        approvals: () => broker.list().pipe(Effect.map((pending) => pending.map(toApproval))),

        decide: (input) =>
          broker.decide(input.approvalId, input.decision).pipe(
            Effect.map((ok) => ({ ok })),
            Effect.tap(() => publishChanged),
          ),

        revokeAllow: (input) =>
          store.allow.get(input.key).pipe(
            Effect.flatMap((existing) => broker.revokeAllow(input.key).pipe(Effect.as({ ok: existing !== undefined }))),
            Effect.tap(() => publishChanged),
          ),

        transcript: (input) =>
          store.transcript
            .read(input.conversationId, input.limit ?? undefined)
            .pipe(Effect.map((turns) => ({ turns }))),

        // Started from a client rather than a tool: no mirror session and no notice, like a blocking call.
        send: (input) =>
          Effect.gen(function* () {
            const stored = yield* store.conversation.get(input.conversationId)
            if (stored === undefined)
              return yield* Effect.die(new Error(`unknown conversation: ${input.conversationId}`))
            const model = input.model ?? stored.model
            const built = buildTurnRequest(
              {
                cli: stored.cli,
                prompt: input.prompt,
                cwd: stored.cwd,
                permission: input.permission,
                conversationId: input.conversationId,
                ...(model !== undefined ? { model } : {}),
              },
              stored.cwd,
            )
            if ("error" in built) return yield* Effect.die(new Error(built.error))
            const req = withApprovals(built.req)
            const mirror: Mirror = { req, notify: false }
            if (input.wait === true) {
              const settled = yield* runs.start(req, { wait: true })
              if (settled.result === undefined) return yield* Effect.die(new Error("the turn settled without a result"))
              yield* finish(settled.result, mirror)
              yield* publishChanged
              return { runId: settled.runId }
            }
            const started = yield* runs.start(req, { onSettled: (result) => finish(result, mirror) })
            yield* publishChanged
            return { runId: started.runId }
          }),

        allowlist: () => store.allow.list(),

        close: (input) =>
          runs.close(input.runId, input.kill === true).pipe(
            Effect.flatMap((closed) =>
              closed === undefined
                ? Effect.die(new Error(`run not found: ${input.runId}`))
                : Effect.succeed({ runId: closed.runId, state: closed.state }),
            ),
            Effect.tap(() => publishChanged),
          ),
      })
      .pipe(Effect.orDie)

    publishChanged = rpc.events.emit("changed", {}).pipe(Effect.ignore)

    yield* ctx.tool
      .transform((editor) => {
        editor.namespace({
          name: "cli",
          description:
            "Run and resume headless turns in external coding CLIs (Claude Code, Antigravity agy). Each turn may modify files in its working directory.",
        })

        editor.add({
          name: "list",
          description:
            "List the external CLIs this bridge can drive, whether their binary is installed, and how many conversations are recorded.",
          input: Schema.Struct({}),
          options: { namespace: "cli", codemode: false },
          execute: () =>
            Effect.gen(function* () {
              const adapters = yield* Effect.forEach(
                CLI_ORDER,
                (cli) =>
                  probe(ADAPTERS[cli].bin).pipe(
                    Effect.map((result) => {
                      const adapter = ADAPTERS[cli]
                      return {
                        name: adapter.name,
                        bin: adapter.bin,
                        available: result.available,
                        ...(result.version !== undefined ? { version: result.version } : {}),
                        ...(adapter.defaultModel !== undefined ? { defaultModel: adapter.defaultModel } : {}),
                        permissions: adapter.permissions,
                        resume: true,
                      }
                    }),
                  ),
                { concurrency: 2 },
              )
              const conversations = yield* store.conversation.list()
              const activeRuns = (yield* runs.snapshots()).filter((snapshot) => snapshot.state === "running").length
              return {
                content: clip(
                  JSON.stringify({ adapters, conversations: conversations.length, activeRuns }, null, 2),
                  MAX_CONTENT,
                ),
              }
            }),
        })

        editor.add({
          name: "start",
          description:
            "Run one headless turn in an external CLI inside cwd and return its answer, usage and cost. The CLI may modify files in cwd; permission 'edits' auto-accepts file edits. Set wait false for a long turn, then poll cli_status. The turn is also mirrored into an OpenCode session of its own, linked to parentSessionID; pass mirror false to run it silently.",
          input: Schema.Struct({
            cli: Cli.CliName.annotate({ description: "CLI to run." }),
            prompt: Schema.String.annotate({ description: "The prompt to send." }),
            cwd: optional(Schema.String).annotate({ description: "Working directory; defaults to the server's." }),
            model: optional(Schema.String).annotate({ description: "Model override." }),
            permission: optional(Cli.Permission).annotate({ description: "How far the CLI may act unsupervised." }),
            conversationId: optional(Schema.String).annotate({ description: "Resume this conversation." }),
            timeoutMs: optional(Schema.Number).annotate({ description: "Turn timeout in milliseconds." }),
            maxBudgetUsd: optional(Schema.Number).annotate({ description: "Spend cap in US dollars." }),
            wait: optional(Schema.Boolean).annotate({ description: "Block until the turn settles." }),
            mirror: optional(Schema.Boolean).annotate({ description: "Mirror the turn into a session." }),
            parentSessionID: optional(Session.ID).annotate({ description: "Session to mirror and notify." }),
          }),
          options: { namespace: "cli", codemode: false },
          execute: (input, context) => launch(input, context),
        })

        editor.add({
          name: "send",
          description:
            "Continue a recorded conversation with one more headless turn. Omit cli, cwd and model to reuse what was recorded for that conversation.",
          input: Schema.Struct({
            conversationId: Schema.String.annotate({ description: "Conversation to continue." }),
            prompt: Schema.String.annotate({ description: "The prompt to send." }),
            cli: optional(Cli.CliName).annotate({ description: "CLI that owns the conversation." }),
            cwd: optional(Schema.String),
            model: optional(Schema.String),
            permission: optional(Cli.Permission),
            timeoutMs: optional(Schema.Number),
            maxBudgetUsd: optional(Schema.Number),
            wait: optional(Schema.Boolean),
            mirror: optional(Schema.Boolean),
            parentSessionID: optional(Session.ID),
          }),
          options: { namespace: "cli", codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const stored = yield* store.conversation.get(input.conversationId)
              if (stored === undefined && input.cli === undefined) {
                return yield* new ToolFailure({
                  message: "unknown conversationId; pass cli to continue a conversation this plugin did not record",
                })
              }
              return yield* launch(
                {
                  ...input,
                  cli: input.cli ?? stored?.cli,
                  cwd: input.cwd ?? stored?.cwd,
                  model: input.model ?? stored?.model,
                  conversationId: input.conversationId,
                },
                context,
              )
            }),
        })

        editor.add({
          name: "status",
          description: "Status of a turn: running state, answer tail, usage, cost, exit code.",
          input: Schema.Struct({ runId: Schema.String.annotate({ description: "Run to inspect." }) }),
          options: { namespace: "cli", codemode: false },
          execute: (input) =>
            Effect.gen(function* () {
              const snapshot = yield* runs.status(input.runId)
              if (snapshot === undefined) return yield* new ToolFailure({ message: `run not found: ${input.runId}` })
              return { content: clip(fmtStatusStr(snapshot), MAX_CONTENT) }
            }),
        })

        editor.add({
          name: "logs",
          description: "Last parsed NDJSON events of a turn, for debugging a stalled or failed CLI.",
          input: Schema.Struct({
            runId: Schema.String.annotate({ description: "Run to inspect." }),
            tail: optional(Schema.Number).annotate({ description: "How many events to return, 1 to 500." }),
          }),
          options: { namespace: "cli", codemode: false },
          execute: (input) =>
            Effect.gen(function* () {
              const logs = yield* runs.logs(input.runId, clampTail(input.tail))
              if (logs === undefined) return yield* new ToolFailure({ message: `run not found: ${input.runId}` })
              const snapshot = yield* runs.status(input.runId)
              const out = {
                runId: input.runId,
                state: snapshot?.state,
                conversationId: snapshot?.conversationId,
                count: logs.count,
                omitted: logs.omitted,
                events: logs.events,
              }
              return { content: clip(JSON.stringify(out, null, 2), MAX_CONTENT) }
            }),
        })

        editor.add({
          name: "close",
          description: "Stop a running turn (SIGTERM, then SIGKILL after five seconds). Idempotent on a finished run.",
          input: Schema.Struct({
            runId: Schema.String.annotate({ description: "Run to stop." }),
            kill: optional(Schema.Boolean).annotate({ description: "Send the kill signal." }),
          }),
          options: { namespace: "cli", codemode: false },
          execute: (input) =>
            Effect.gen(function* () {
              const closed = yield* runs.close(input.runId, input.kill === true)
              if (closed === undefined) return yield* new ToolFailure({ message: `run not found: ${input.runId}` })
              yield* publishChanged
              return { content: JSON.stringify({ runId: closed.runId, state: closed.state }, null, 2) }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
})
