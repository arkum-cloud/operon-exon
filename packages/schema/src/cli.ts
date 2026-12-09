export * as Cli from "./cli.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

/** Supported external CLI names. */
export const CliName = Schema.Literals(["claude", "agy"])
export type CliName = typeof CliName.Type

/** Permission level passed to a headless CLI turn. */
export const Permission = Schema.Literals(["safe", "edits", "full"])
export type Permission = typeof Permission.Type

/**
 * How each CLI is resumed outside the bridge: the binary to run and the flag taking a conversation id.
 * The bridge passes the same flag to the child, and the panel copies the command that reopens a conversation.
 */
export const ResumeSpec: Record<CliName, { readonly bin: string; readonly flag: string }> = {
  claude: { bin: "claude", flag: "--resume" },
  agy: { bin: "agy", flag: "--conversation" },
}

/** Quotes `value` for a POSIX shell when it holds anything beyond safe characters. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'"
}

/** A shell command that resumes `conversationId` in `cwd`, for a person to paste into a terminal. */
export function resumeCommand(cli: CliName, cwd: string, conversationId: string): string {
  const spec = ResumeSpec[cli]
  return `cd ${shellQuote(cwd)} && ${spec.bin} ${spec.flag} ${shellQuote(conversationId)}`
}

/**
 * All states a run can be in. `running` is the in-flight state; the rest are terminal.
 * `killed` means the run was stopped on request; `cancelled` is never stored here (it lives
 * only in conversation history via `mapTurnStatus`).
 */
export const RunState = Schema.Literals(["running", "completed", "error", "timeout", "killed"])
export type RunState = typeof RunState.Type

/** Numeric usage counters keyed by metric name (e.g. `input_tokens`, `output_tokens`). */
export const Usage = Schema.Record(Schema.String, Schema.Number)
export type Usage = typeof Usage.Type

/** Snapshot of an in-flight or settled run, as returned by `runs`. */
export interface RunSnapshot extends Schema.Schema.Type<typeof RunSnapshot> {}
export const RunSnapshot = Schema.Struct({
  /** Stable run identifier (prefix `run_`). */
  runId: Schema.String,
  /** Which external CLI executed this run. */
  cli: CliName,
  /** Current lifecycle state. */
  state: RunState,
  /** CLI-assigned conversation identifier; absent until the first event that provides it. */
  conversationId: optional(Schema.String),
  /** OpenCode session that launched the run and receives its completion notice; absent for client-started runs. */
  originSessionID: optional(Schema.String),
  /** Session that mirrors this turn's transcript; absent when the turn ran without a mirror or before it was created. */
  mirrorSessionID: optional(Schema.String),
  /** Title of the mirror session when this run created it. Absent when the conversation already had a session. */
  mirrorTitle: optional(Schema.String),
  /** Tail of the accumulated answer text (up to 4 000 characters). */
  textTail: Schema.String,
  /** Total characters accumulated in the answer so far. */
  answerChars: Schema.Number,
  /** Token usage reported by the CLI, if available. */
  usage: optional(Usage),
  /** Monetary cost in US dollars reported by the CLI, if available. */
  costUsd: optional(Schema.Number),
  /** Human-readable error description when the run failed. */
  error: optional(Schema.String),
  /** Process exit code, or null if the process did not exit cleanly. */
  exitCode: Schema.NullOr(Schema.Number),
  /** Epoch milliseconds at which the run started; lets a client tick the elapsed time without re-polling. */
  startedAt: Schema.Number,
  /** Wall-clock duration from start to settlement (or now, if still running). */
  durationMs: Schema.Number,
  /** Number of NDJSON events parsed from the CLI's stdout. */
  eventCount: Schema.Number,
  /** Tail of stderr output (up to 2 000 characters). */
  stderrTail: Schema.String,
  /** Diagnostic notes appended by the runner (truncation, oversized lines, etc.). */
  notes: optional(Schema.Array(Schema.String)),
}).annotate({ identifier: "Cli.RunSnapshot" })

/** Terminal status as recorded in conversation history. `killed` becomes `cancelled`. */
export const LastStatus = Schema.Literals(["completed", "error", "timeout", "cancelled"])
export type LastStatus = typeof LastStatus.Type

/** A stored CLI conversation that can be resumed. */
export interface Conversation extends Schema.Schema.Type<typeof Conversation> {}
export const Conversation = Schema.Struct({
  /** CLI-assigned conversation identifier. */
  conversationId: Schema.String,
  /** Which CLI owns this conversation. */
  cli: CliName,
  /** Working directory where this conversation was started. */
  cwd: Schema.String,
  /** Model override used when the conversation was created, if any. */
  model: optional(Schema.String),
  /** OpenCode session that mirrors this conversation, if one was created. */
  sessionID: optional(Schema.String),
  /** Short human-readable title, if assigned. */
  title: optional(Schema.String),
  /** Milliseconds since epoch of the last turn. */
  updatedAt: Schema.Number,
  /** How the conversation's last turn ended. */
  lastStatus: optional(LastStatus),
  /** Monetary cost of the last turn in US dollars, when reported. */
  lastCostUsd: optional(Schema.Number),
  /** Error the CLI reported for the last turn, when it failed. */
  lastError: optional(Schema.String),
}).annotate({ identifier: "Cli.Conversation" })

/** One recorded turn appended to a conversation's transcript. */
export interface Turn extends Schema.Schema.Type<typeof Turn> {}
export const Turn = Schema.Struct({
  /** Milliseconds since epoch when the turn completed. */
  at: Schema.Number,
  /** The user prompt sent to the CLI. */
  prompt: Schema.String,
  /** The CLI's answer text. */
  answer: Schema.String,
  /** How the turn ended. */
  status: LastStatus,
  /** Monetary cost in US dollars, when reported. */
  costUsd: optional(Schema.Number),
}).annotate({ identifier: "Cli.Turn" })

/** A persisted always-allow grant for a tool within a conversation. */
export interface AllowEntry extends Schema.Schema.Type<typeof AllowEntry> {}
export const AllowEntry = Schema.Struct({
  /** Storage key: `cli:<conversationId>:<tool>`. */
  key: Schema.String,
  /** Tool name that was granted. */
  tool: Schema.String,
  /** Conversation scope; absent for a global grant. */
  conversationId: optional(Schema.String),
  /** Milliseconds since epoch when the grant was recorded. */
  addedAt: Schema.Number,
}).annotate({ identifier: "Cli.AllowEntry" })

/** A pending tool-call approval waiting for a human decision. */
export interface Approval extends Schema.Schema.Type<typeof Approval> {}
export const Approval = Schema.Struct({
  /** Stable approval request identifier. */
  id: Schema.String,
  /** The run that triggered this approval request. */
  runId: Schema.String,
  /** Conversation the approval belongs to, if known. */
  conversationId: optional(Schema.String),
  /** Tool name the CLI wants to call (e.g. `Bash`, `Write`). */
  tool: Schema.String,
  /** Short human-readable description of the call, used as the panel label. */
  summary: Schema.String,
  /** Milliseconds since epoch when the request was received. */
  createdAt: Schema.Number,
  /** Milliseconds since epoch after which the request is automatically denied. */
  expiresAt: Schema.Number,
}).annotate({ identifier: "Cli.Approval" })

/**
 * RPC contract for the native CLI-bridge. Clients list runs, conversations, and approvals,
 * act on pending approvals, and stay current via the `changed` event, which is published
 * whenever any of those collections changes (a run settles, a conversation is recorded,
 * or an approval arrives or expires).
 */
export const Definition = Rpc.define({
  id: "opencode.cli",
  methods: {
    /** Return all known runs (in-flight and recently settled). */
    runs: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(RunSnapshot)),
    },
    /** Return all stored conversations. */
    conversations: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Conversation)),
    },
    /** Return all pending approval requests. */
    approvals: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(Approval)),
    },
    /**
     * Submit a human decision for a pending approval request.
     * `allow` permits this call once; `always` persists the grant for the conversation;
     * `deny` refuses the call.
     */
    decide: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          approvalId: Schema.String,
          decision: Schema.Literals(["allow", "always", "deny"]),
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ ok: Schema.Boolean })),
    },
    /** Revoke a persisted always-allow grant by its allowlist key (`cli:conversationId:tool`). */
    revokeAllow: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ key: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ ok: Schema.Boolean })),
    },
    /** Return the last `limit` (default 200) turns for a stored conversation. */
    transcript: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ conversationId: Schema.String, limit: optional(Schema.Number) }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ turns: Schema.Array(Turn) })),
    },
    /**
     * Start a new turn in an existing conversation. `wait: true` (default false) blocks until
     * the turn settles and returns the same `runId`; `wait: false` returns immediately.
     */
    send: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          conversationId: Schema.String,
          prompt: Schema.String,
          permission: optional(Permission),
          model: optional(Schema.String),
          wait: optional(Schema.Boolean),
        }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ runId: Schema.String })),
    },
    /** Return the current always-allow grants. */
    allowlist: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Array(AllowEntry)),
    },
    /**
     * Inspect or stop a run. `kill: true` sends SIGTERM then SIGKILL after 5 s;
     * `kill: false` (default) only reads the current state.
     */
    close: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ runId: Schema.String, kill: optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ runId: Schema.String, state: RunState })),
    },
  },
  events: {
    /** Published whenever a run, conversation, or approval changes. */
    changed: {
      schema: Schema.toStandardSchemaV1(Schema.Struct({})),
    },
  },
})
