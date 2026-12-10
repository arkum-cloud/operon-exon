/** Supported external CLI names. */
export type CliName = "claude" | "agy"

/** Permission level for a headless turn. */
export type Permission = "safe" | "edits" | "full"

/** Terminal status of a completed or failed turn. */
export type TurnStatus = "completed" | "error" | "timeout" | "killed"

/** Terminal status as recorded in conversation history. `killed` becomes `cancelled`. */
export type LastStatus = "completed" | "error" | "timeout" | "cancelled"

/** Maps a turn's terminal status to the value stored in conversation history. */
export function mapTurnStatus(status: TurnStatus): LastStatus {
  return status === "killed" ? "cancelled" : status
}

/** Parameters for one headless CLI turn. */
export interface TurnRequest {
  cli: CliName
  prompt: string
  cwd: string
  model?: string
  permission: Permission
  conversationId?: string
  timeoutMs: number
  maxBudgetUsd?: number
  /**
   * Routes the turn's tool approvals to the loopback broker. Set for every
   * permission but `full`, where the CLI has nothing left to ask.
   */
  approvals?: { url: string; token: string; mcpConfigPath: string }
}

/** Numeric usage counters keyed by metric name. */
export type Usage = Record<string, number>

/** Mutable state accumulated while reading NDJSON lines from the child process. */
export interface Accumulator {
  answer: string
  conversationId?: string
  /** The model the CLI reported for this turn, when it names one. */
  model?: string
  usage?: Usage
  costUsd?: number
  error?: string
  /** Set to true when a terminal event (result / done) has been parsed. */
  done: boolean
  /**
   * The assistant message whose text already arrived as `stream_event` deltas. Claude repeats that whole text in
   * trailing `assistant` events (one per content block), so the message id keeps the answer from being counted twice.
   */
  streamedMessageID?: string
  /** The message opened by the last `message_start`, which is the one a text delta belongs to. */
  currentMessageID?: string
  /** All successfully parsed JSON objects from stdout, capped at MAX_EVENTS. */
  events: unknown[]
  /** Raw lines that could not be parsed as JSON objects, capped at MAX_RAW_LINES. */
  rawLines: string[]
  /** Diagnostic notes appended by the runner (truncation, errors, etc.). */
  notes: string[]
}

/** The final result returned when a turn settles. */
export interface TurnResult {
  runId: string
  cli: CliName
  conversationId?: string
  status: TurnStatus
  text: string
  durationMs: number
  exitCode: number | null
  /** The model the CLI reported running this turn, when it names one. */
  model?: string
  usage?: Usage
  costUsd?: number
  error?: string
  notes?: string[]
}

/** Options passed to `Adapter.prepare`. */
export interface PrepareOptions {
  /** When set, the turn routes tool approvals through the given MCP config file. */
  permissionMcp?: { configPath: string }
}

/** The argv and stdin that result from preparing a turn request. */
export interface PreparedTurn {
  args: string[]
  /** Written to the child's stdin and closed. `null` means stdin is closed immediately. */
  stdin: string | null
  /** The conversation id that will be used for this turn (new or resumed). */
  conversationId?: string
}

/** Interface each CLI adapter must implement. */
export interface Adapter {
  name: CliName
  bin: string
  defaultModel?: string
  permissions: Permission[]
  /** Whether this CLI supports the ACP approval transport for `safe`/`edits` turns. */
  acp?: boolean
  prepare(req: TurnRequest, options?: PrepareOptions): PreparedTurn
  parseLine(line: string, acc: Accumulator): void
}

/** Returns an empty, mutable accumulator for a fresh turn. */
export function emptyAccumulator(): Accumulator {
  return { answer: "", done: false, events: [], rawLines: [], notes: [] }
}
