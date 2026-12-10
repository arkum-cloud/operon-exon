import { Cli } from "@opencode/schema/cli"
import { randomUUID } from "node:crypto"
import type {
  Accumulator,
  Adapter,
  CliName,
  Permission,
  PrepareOptions,
  PreparedTurn,
  TurnRequest,
  Usage,
} from "./types.js"

const CLAUDE_DEFAULT_MODEL = "claude-sonnet-4-6"

const CLAUDE_PERMISSION_MODE: Record<Permission, string> = {
  safe: "default",
  edits: "acceptEdits",
  full: "bypassPermissions",
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) return v
  }
  return undefined
}

function mergeUsage(acc: Accumulator, raw: unknown): void {
  if (!isPlainObject(raw)) return
  const next: Usage = acc.usage ? { ...acc.usage } : {}
  let found = false
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      next[key] = value
      found = true
    }
  }
  if (found) acc.usage = next
}

/** Parses one stdout line as a JSON object, appending to `acc.events` or `acc.rawLines`. */
function parseJsonObject(line: string, acc: Accumulator): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    acc.rawLines.push(line.slice(0, 500))
    return undefined
  }
  if (!isPlainObject(parsed)) {
    acc.rawLines.push(line.slice(0, 500))
    return undefined
  }
  acc.events.push(parsed)
  return parsed
}

const claudeAdapter: Adapter = {
  name: "claude",
  bin: "claude",
  defaultModel: CLAUDE_DEFAULT_MODEL,
  permissions: ["safe", "edits", "full"],

  prepare(req: TurnRequest, options?: PrepareOptions): PreparedTurn {
    const isResume = typeof req.conversationId === "string" && req.conversationId.length > 0
    // SAFETY: isResume guards that conversationId is a non-empty string.
    const conversationId = isResume ? (req.conversationId as string) : randomUUID()
    const args = ["--print", "--output-format", "stream-json", "--verbose"]
    // Without partial messages the CLI repeats the whole answer once per assistant turn, which leaves nothing for the
    // live tail to sample: the composer pill and the mirror would stay empty until the turn ends.
    args.push("--include-partial-messages")

    if (isResume) {
      args.push(Cli.ResumeSpec.claude.flag, conversationId)
    } else {
      args.push("--session-id", conversationId)
    }

    args.push("--model", req.model ?? CLAUDE_DEFAULT_MODEL)
    args.push("--permission-mode", CLAUDE_PERMISSION_MODE[req.permission])

    // `--permission-prompt-tool` routes tool calls the mode does not auto-accept to
    // the stdio MCP server, which blocks until the panel renders a decision.
    if (options?.permissionMcp !== undefined) {
      args.push("--mcp-config", options.permissionMcp.configPath)
      args.push("--permission-prompt-tool", "mcp__clibridge__approve")
    }

    if (typeof req.maxBudgetUsd === "number" && Number.isFinite(req.maxBudgetUsd) && req.maxBudgetUsd > 0) {
      args.push("--max-budget-usd", String(req.maxBudgetUsd))
    }

    return { args, stdin: req.prompt, conversationId }
  },

  parseLine(line: string, acc: Accumulator): void {
    const o = parseJsonObject(line, acc)
    if (!o) return

    if (o.type === "system" && o.subtype === "init") {
      if (typeof o.session_id === "string") acc.conversationId = o.session_id
      // The init event names the model the CLI resolved, including when the bridge passed `--model`.
      if (typeof o.model === "string") acc.model = o.model
      return
    }

    if (o.type === "stream_event") {
      if (!isPlainObject(o.event)) return
      const event = o.event
      if (event.type === "message_start" && isPlainObject(event.message) && typeof event.message.id === "string") {
        acc.currentMessageID = event.message.id
        return
      }
      // Only visible prose: `thinking_delta` and `input_json_delta` stay out of the answer.
      if (event.type === "content_block_delta" && isPlainObject(event.delta)) {
        if (event.delta.type === "text_delta" && typeof event.delta.text === "string") {
          acc.answer += event.delta.text
          if (acc.currentMessageID !== undefined) acc.streamedMessageID = acc.currentMessageID
        }
      }
      return
    }

    if (o.type === "assistant") {
      if (isPlainObject(o.message)) {
        // Claude emits one `assistant` event per content block of the same message, so a message that
        // streamed text stays marked for all of them; clearing on the first repeat re-added the whole answer.
        const streamed = typeof o.message.id === "string" && o.message.id === acc.streamedMessageID
        if (!streamed && Array.isArray(o.message.content)) {
          for (const block of o.message.content) {
            // Thinking blocks are excluded so internal reasoning never enters acc.answer.
            if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
              acc.answer += block.text
            }
          }
        }
        mergeUsage(acc, o.message.usage)
      }
      return
    }

    if (o.type === "result" || (o.type === undefined && "total_cost_usd" in o)) {
      acc.done = true
      if (typeof o.total_cost_usd === "number") acc.costUsd = o.total_cost_usd
      if (typeof o.session_id === "string") acc.conversationId = o.session_id
      // `modelUsage` is keyed by the model names the turn actually billed.
      if (acc.model === undefined && isPlainObject(o.modelUsage)) {
        const [name] = Object.keys(o.modelUsage)
        if (name !== undefined) acc.model = name
      }
      mergeUsage(acc, o.usage)
      if (o.is_error === true || (typeof o.subtype === "string" && o.subtype !== "success")) {
        acc.error = firstString(o.result, o.error, o.subtype) ?? "claude reported an error"
      }
    }
  },
}

const agyAdapter: Adapter = {
  name: "agy",
  bin: "agy",
  permissions: ["safe", "edits", "full"],
  acp: true,

  prepare(req: TurnRequest): PreparedTurn {
    // agy requires the prompt attached to --print= in a single argv element so stdin can remain closed.
    const args = ["--print=" + req.prompt, "--output-format", "stream-json"]

    if (req.model) {
      args.push("--model", req.model)
    }

    if (req.permission === "edits" || req.permission === "full") {
      args.push("--dangerously-skip-permissions")
    }

    if (typeof req.conversationId === "string" && req.conversationId.length > 0) {
      args.push(Cli.ResumeSpec.agy.flag, req.conversationId)
    }

    const prepared: PreparedTurn = { args, stdin: null }
    if (req.conversationId !== undefined) prepared.conversationId = req.conversationId
    return prepared
  },

  parseLine(line: string, acc: Accumulator): void {
    const o = parseJsonObject(line, acc)
    if (!o) return

    if (o.event === "init") {
      if (typeof o.conversation_id === "string") acc.conversationId = o.conversation_id
      if (typeof o.model === "string") acc.model = o.model
      return
    }

    if (o.event === "step_update") {
      if (!isPlainObject(o.step_update)) return
      const s = o.step_update
      if (s.step_type === "agent_response" && typeof s.text_delta === "string") {
        acc.answer += s.text_delta
      }
      if (s.state === "DONE") {
        mergeUsage(acc, s.usage)
      }
      if (typeof s.conversation_id === "string") {
        acc.conversationId = s.conversation_id
      }
      return
    }

    if (o.event === "result") {
      if (!isPlainObject(o.result)) return
      const r = o.result
      acc.done = true
      if (typeof r.conversation_id === "string") acc.conversationId = r.conversation_id
      mergeUsage(acc, r.usage)
      if (acc.answer === "" && typeof r.response === "string") {
        acc.answer = r.response
      }
      if (r.status !== "SUCCESS") {
        acc.error = firstString(r.error, r.status) ?? "agy reported an error"
      }
    }
  },
}

export const ADAPTERS: Record<CliName, Adapter> = {
  claude: claudeAdapter,
  agy: agyAdapter,
}

/** Returns the adapter for the given CLI name, or `undefined` if unknown. */
export function getAdapter(name: string): Adapter | undefined {
  return Object.hasOwn(ADAPTERS, name) ? ADAPTERS[name as CliName] : undefined
}
