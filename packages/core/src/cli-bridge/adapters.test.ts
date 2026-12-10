import { describe, expect, test } from "bun:test"
import { ADAPTERS, getAdapter } from "./adapters.js"
import { emptyAccumulator } from "./types.js"
import type { Permission, TurnRequest } from "./types.js"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function req(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    cli: "claude",
    prompt: "hello",
    cwd: "/repo",
    permission: "edits",
    timeoutMs: 60000,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// claude adapter — argv construction
// ---------------------------------------------------------------------------

describe("claude adapter — new turn", () => {
  test("base flags always present", () => {
    const { args } = ADAPTERS.claude.prepare(req())
    expect(args).toContain("--print")
    expect(args).toContain("--output-format")
    expect(args).toContain("stream-json")
    expect(args).toContain("--verbose")
  })

  test("asks for partial messages so the live tail has deltas to sample", () => {
    const { args } = ADAPTERS.claude.prepare(req())
    expect(args).toContain("--include-partial-messages")
  })

  test("new turn uses --session-id", () => {
    const { args, conversationId } = ADAPTERS.claude.prepare(req())
    expect(args).toContain("--session-id")
    expect(typeof conversationId).toBe("string")
    expect(conversationId!.length).toBeGreaterThan(0)
    expect(args).not.toContain("--resume")
  })

  test("continuation uses --resume with the given id", () => {
    const { args } = ADAPTERS.claude.prepare(req({ conversationId: "abc-123" }))
    const idx = args.indexOf("--resume")
    expect(idx).toBeGreaterThan(-1)
    expect(args[idx + 1]).toBe("abc-123")
    expect(args).not.toContain("--session-id")
  })

  test("conversationId is preserved on continuation", () => {
    const { conversationId } = ADAPTERS.claude.prepare(req({ conversationId: "abc-123" }))
    expect(conversationId).toBe("abc-123")
  })
})

describe("claude adapter — permission modes", () => {
  const cases: [Permission, string][] = [
    ["safe", "default"],
    ["edits", "acceptEdits"],
    ["full", "bypassPermissions"],
  ]
  for (const [perm, mode] of cases) {
    test(`permission=${perm} → --permission-mode ${mode}`, () => {
      const { args } = ADAPTERS.claude.prepare(req({ permission: perm }))
      const idx = args.indexOf("--permission-mode")
      expect(idx).toBeGreaterThan(-1)
      expect(args[idx + 1]).toBe(mode)
    })
  }
})

describe("claude adapter — model", () => {
  test("default model is used when model is not given", () => {
    const { args } = ADAPTERS.claude.prepare(req())
    const idx = args.indexOf("--model")
    expect(idx).toBeGreaterThan(-1)
    expect(args[idx + 1]).toBe("claude-sonnet-4-6")
  })

  test("custom model is passed through", () => {
    const { args } = ADAPTERS.claude.prepare(req({ model: "claude-opus-5-5" }))
    const idx = args.indexOf("--model")
    expect(idx).toBeGreaterThan(-1)
    expect(args[idx + 1]).toBe("claude-opus-5-5")
  })

  test("the init event reports the model the CLI resolved", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "claude-sonnet-4-6" }),
      acc,
    )
    expect(acc.model).toBe("claude-sonnet-4-6")
  })

  test("the result's modelUsage names the model when init did not", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "result", total_cost_usd: 0.1, modelUsage: { "claude-opus-5-5": { input_tokens: 1 } } }),
      acc,
    )
    expect(acc.model).toBe("claude-opus-5-5")
  })

  test("init wins over modelUsage", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(JSON.stringify({ type: "system", subtype: "init", model: "a" }), acc)
    ADAPTERS.claude.parseLine(JSON.stringify({ type: "result", modelUsage: { b: {} } }), acc)
    expect(acc.model).toBe("a")
  })
})

describe("claude adapter — maxBudgetUsd", () => {
  test("omitted when not given", () => {
    const { args } = ADAPTERS.claude.prepare(req())
    expect(args).not.toContain("--max-budget-usd")
  })

  test("omitted when zero", () => {
    const { args } = ADAPTERS.claude.prepare(req({ maxBudgetUsd: 0 }))
    expect(args).not.toContain("--max-budget-usd")
  })

  test("omitted when negative", () => {
    const { args } = ADAPTERS.claude.prepare(req({ maxBudgetUsd: -1 }))
    expect(args).not.toContain("--max-budget-usd")
  })

  test("included when positive", () => {
    const { args } = ADAPTERS.claude.prepare(req({ maxBudgetUsd: 1.5 }))
    const idx = args.indexOf("--max-budget-usd")
    expect(idx).toBeGreaterThan(-1)
    expect(args[idx + 1]).toBe("1.5")
  })
})

describe("claude adapter — MCP approval gate", () => {
  test("no MCP flags without permissionMcp option", () => {
    const { args } = ADAPTERS.claude.prepare(req())
    expect(args).not.toContain("--mcp-config")
    expect(args).not.toContain("--permission-prompt-tool")
  })

  test("adds --mcp-config and --permission-prompt-tool when permissionMcp is given", () => {
    const { args } = ADAPTERS.claude.prepare(req(), { permissionMcp: { configPath: "/tmp/mcp.json" } })
    const mcpIdx = args.indexOf("--mcp-config")
    expect(mcpIdx).toBeGreaterThan(-1)
    expect(args[mcpIdx + 1]).toBe("/tmp/mcp.json")
    const toolIdx = args.indexOf("--permission-prompt-tool")
    expect(toolIdx).toBeGreaterThan(-1)
    expect(args[toolIdx + 1]).toBe("mcp__clibridge__approve")
  })
})

describe("claude adapter — stdin", () => {
  test("prompt is written to stdin", () => {
    const { stdin } = ADAPTERS.claude.prepare(req({ prompt: "my prompt" }))
    expect(stdin).toBe("my prompt")
  })
})

// ---------------------------------------------------------------------------
// agy adapter — argv construction
// ---------------------------------------------------------------------------

describe("agy adapter — new turn", () => {
  test("prompt embedded in --print=", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy", prompt: "hello world" })
    expect(args[0]).toBe("--print=hello world")
  })

  test("stream-json format flag is present", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy" })
    expect(args).toContain("--output-format")
    expect(args).toContain("stream-json")
  })

  test("stdin is null", () => {
    const { stdin } = ADAPTERS.agy.prepare({ ...req(), cli: "agy" })
    expect(stdin).toBeNull()
  })

  test("no --conversation flag on new turn", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy" })
    expect(args).not.toContain("--conversation")
  })

  test("continuation adds --conversation flag", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy", conversationId: "conv-42" })
    const idx = args.indexOf("--conversation")
    expect(idx).toBeGreaterThan(-1)
    expect(args[idx + 1]).toBe("conv-42")
  })
})

describe("agy adapter — permission modes", () => {
  test("safe: no --dangerously-skip-permissions", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy", permission: "safe" })
    expect(args).not.toContain("--dangerously-skip-permissions")
  })

  test("edits: adds --dangerously-skip-permissions", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy", permission: "edits" })
    expect(args).toContain("--dangerously-skip-permissions")
  })

  test("full: adds --dangerously-skip-permissions", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy", permission: "full" })
    expect(args).toContain("--dangerously-skip-permissions")
  })
})

describe("agy adapter — model", () => {
  test("no --model flag when model is not given", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy" })
    expect(args).not.toContain("--model")
  })

  test("--model flag included when model is given", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy", model: "agy-pro" })
    const idx = args.indexOf("--model")
    expect(idx).toBeGreaterThan(-1)
    expect(args[idx + 1]).toBe("agy-pro")
  })
})

describe("agy adapter — maxBudgetUsd is ignored", () => {
  test("no --max-budget-usd even when given", () => {
    const { args } = ADAPTERS.agy.prepare({ ...req(), cli: "agy", maxBudgetUsd: 2.0 })
    expect(args).not.toContain("--max-budget-usd")
  })
})

describe("agy adapter — conversationId on PreparedTurn", () => {
  test("absent on new turn", () => {
    const prepared = ADAPTERS.agy.prepare({ ...req(), cli: "agy" })
    expect(prepared.conversationId).toBeUndefined()
  })

  test("preserved on continuation", () => {
    const prepared = ADAPTERS.agy.prepare({ ...req(), cli: "agy", conversationId: "conv-99" })
    expect(prepared.conversationId).toBe("conv-99")
  })
})

// ---------------------------------------------------------------------------
// claude parseLine — event parsing
// ---------------------------------------------------------------------------

describe("claude parseLine — partial messages", () => {
  function stream(type: string, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ type: "stream_event", event: { type, ...extra } })
  }

  test("accumulates text_delta chunks as they arrive", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(stream("message_start", { message: { id: "msg_1", role: "assistant" } }), acc)
    ADAPTERS.claude.parseLine(stream("content_block_delta", { delta: { type: "text_delta", text: "Comp" } }), acc)
    ADAPTERS.claude.parseLine(stream("content_block_delta", { delta: { type: "text_delta", text: "ris" } }), acc)
    expect(acc.answer).toBe("Compris")
  })

  test("ignores thinking and tool-input deltas", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(stream("message_start", { message: { id: "msg_1" } }), acc)
    ADAPTERS.claude.parseLine(
      stream("content_block_delta", { delta: { type: "thinking_delta", thinking: "hmm" } }),
      acc,
    )
    ADAPTERS.claude.parseLine(
      stream("content_block_delta", { delta: { type: "input_json_delta", partial_json: "{}" } }),
      acc,
    )
    expect(acc.answer).toBe("")
  })

  test("the trailing assistant event does not append the streamed text twice", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(stream("message_start", { message: { id: "msg_1" } }), acc)
    ADAPTERS.claude.parseLine(stream("content_block_delta", { delta: { type: "text_delta", text: "Bonjour" } }), acc)
    ADAPTERS.claude.parseLine(
      JSON.stringify({
        type: "assistant",
        message: { id: "msg_1", content: [{ type: "text", text: "Bonjour" }], usage: { input_tokens: 3 } },
      }),
      acc,
    )
    expect(acc.answer).toBe("Bonjour")
    expect(acc.usage).toEqual({ input_tokens: 3 })
  })

  test("one assistant event per content block repeats the same text once, not per block", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(stream("message_start", { message: { id: "msg_1" } }), acc)
    ADAPTERS.claude.parseLine(stream("content_block_delta", { delta: { type: "text_delta", text: "Bonjour" } }), acc)
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "assistant", message: { id: "msg_1", content: [{ type: "thinking", thinking: "hmm" }] } }),
      acc,
    )
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "assistant", message: { id: "msg_1", content: [{ type: "text", text: "Bonjour" }] } }),
      acc,
    )
    expect(acc.answer).toBe("Bonjour")
  })

  test("a message that streamed no text is appended on its assistant event", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(stream("message_start", { message: { id: "msg_1" } }), acc)
    ADAPTERS.claude.parseLine(stream("content_block_delta", { delta: { type: "text_delta", text: "first" } }), acc)
    ADAPTERS.claude.parseLine(stream("message_start", { message: { id: "msg_2" } }), acc)
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "second" }] } }),
      acc,
    )
    expect(acc.answer).toBe("firstsecond")
  })

  test("an assistant message that streamed nothing is still appended", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(stream("message_start", { message: { id: "msg_1" } }), acc)
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "second turn" }] } }),
      acc,
    )
    expect(acc.answer).toBe("second turn")
  })
})

describe("claude parseLine — system init", () => {
  test("extracts session_id from init event", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-abc" }), acc)
    expect(acc.conversationId).toBe("sess-abc")
    expect(acc.done).toBe(false)
  })
})

describe("claude parseLine — assistant text", () => {
  test("accumulates text blocks", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Hello " },
            { type: "tool_use", id: "t1", name: "Bash", input: {} },
            { type: "text", text: "world" },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
      acc,
    )
    expect(acc.answer).toBe("Hello world")
    expect(acc.usage).toEqual({ input_tokens: 10, output_tokens: 5 })
  })

  test("ignores thinking blocks", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "internal" },
            { type: "text", text: "visible" },
          ],
        },
      }),
      acc,
    )
    expect(acc.answer).toBe("visible")
  })

  test("merges usage across multiple assistant events", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "assistant", message: { content: [], usage: { input_tokens: 10 } } }),
      acc,
    )
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "assistant", message: { content: [], usage: { output_tokens: 20 } } }),
      acc,
    )
    expect(acc.usage).toEqual({ input_tokens: 10, output_tokens: 20 })
  })
})

describe("claude parseLine — result event", () => {
  test("success result sets done and cost", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        total_cost_usd: 0.0012,
        session_id: "sess-xyz",
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
      acc,
    )
    expect(acc.done).toBe(true)
    expect(acc.costUsd).toBe(0.0012)
    expect(acc.conversationId).toBe("sess-xyz")
    expect(acc.usage).toEqual({ input_tokens: 100, output_tokens: 50 })
    expect(acc.error).toBeUndefined()
  })

  test("error result sets acc.error", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(
      JSON.stringify({ type: "result", subtype: "error_during_execution", result: "tool failure" }),
      acc,
    )
    expect(acc.done).toBe(true)
    expect(acc.error).toBe("tool failure")
  })

  test("is_error flag sets acc.error", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(JSON.stringify({ type: "result", is_error: true }), acc)
    expect(acc.error).toBe("claude reported an error")
  })

  test("legacy result event without type field", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(JSON.stringify({ total_cost_usd: 0.5, session_id: "leg-1" }), acc)
    expect(acc.done).toBe(true)
    expect(acc.costUsd).toBe(0.5)
  })
})

describe("claude parseLine — unknown events are tolerated", () => {
  test("unknown event does not throw and is added to events", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine(JSON.stringify({ type: "future_event", payload: { x: 1 } }), acc)
    expect(acc.events.length).toBe(1)
    expect(acc.done).toBe(false)
  })

  test("non-JSON line goes to rawLines", () => {
    const acc = emptyAccumulator()
    ADAPTERS.claude.parseLine("not json at all", acc)
    expect(acc.rawLines.length).toBe(1)
    expect(acc.events.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// agy parseLine — event parsing
// ---------------------------------------------------------------------------

describe("agy parseLine — init event", () => {
  test("extracts conversation_id from init", () => {
    const acc = emptyAccumulator()
    ADAPTERS.agy.parseLine(JSON.stringify({ event: "init", conversation_id: "agy-conv-1" }), acc)
    expect(acc.conversationId).toBe("agy-conv-1")
    expect(acc.done).toBe(false)
  })
})

describe("agy parseLine — step_update", () => {
  test("accumulates text from agent_response steps", () => {
    const acc = emptyAccumulator()
    ADAPTERS.agy.parseLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_type: "agent_response", text_delta: "Hello " },
      }),
      acc,
    )
    ADAPTERS.agy.parseLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_type: "agent_response", text_delta: "world" },
      }),
      acc,
    )
    expect(acc.answer).toBe("Hello world")
  })

  test("merges usage from DONE step", () => {
    const acc = emptyAccumulator()
    ADAPTERS.agy.parseLine(
      JSON.stringify({
        event: "step_update",
        step_update: { state: "DONE", usage: { input_tokens: 42, output_tokens: 7 } },
      }),
      acc,
    )
    expect(acc.usage).toEqual({ input_tokens: 42, output_tokens: 7 })
  })

  test("extracts conversation_id from step_update", () => {
    const acc = emptyAccumulator()
    ADAPTERS.agy.parseLine(
      JSON.stringify({
        event: "step_update",
        step_update: { conversation_id: "agy-conv-2" },
      }),
      acc,
    )
    expect(acc.conversationId).toBe("agy-conv-2")
  })
})

describe("agy parseLine — result event", () => {
  test("success result sets done and conversationId", () => {
    const acc = emptyAccumulator()
    acc.answer = "some text"
    ADAPTERS.agy.parseLine(
      JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "agy-99" } }),
      acc,
    )
    expect(acc.done).toBe(true)
    expect(acc.conversationId).toBe("agy-99")
    expect(acc.error).toBeUndefined()
  })

  test("non-SUCCESS status sets acc.error", () => {
    const acc = emptyAccumulator()
    ADAPTERS.agy.parseLine(JSON.stringify({ event: "result", result: { status: "FAILED", error: "tool denied" } }), acc)
    expect(acc.done).toBe(true)
    expect(acc.error).toBe("tool denied")
  })

  test("falls back to response field when answer is empty", () => {
    const acc = emptyAccumulator()
    ADAPTERS.agy.parseLine(
      JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "fallback text" } }),
      acc,
    )
    expect(acc.answer).toBe("fallback text")
  })

  test("does not overwrite existing answer with response fallback", () => {
    const acc = emptyAccumulator()
    acc.answer = "streaming text"
    ADAPTERS.agy.parseLine(
      JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "fallback text" } }),
      acc,
    )
    expect(acc.answer).toBe("streaming text")
  })
})

describe("agy parseLine — unknown events are tolerated", () => {
  test("unknown event does not throw", () => {
    const acc = emptyAccumulator()
    ADAPTERS.agy.parseLine(JSON.stringify({ event: "unknown_future", data: {} }), acc)
    expect(acc.done).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// getAdapter
// ---------------------------------------------------------------------------

describe("getAdapter", () => {
  test("returns adapter for known names", () => {
    expect(getAdapter("claude")).toBeDefined()
    expect(getAdapter("agy")).toBeDefined()
  })

  test("returns undefined for unknown name", () => {
    expect(getAdapter("gemini")).toBeUndefined()
    expect(getAdapter("")).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// acp flag
// ---------------------------------------------------------------------------

describe("acp flag", () => {
  test("agy has acp: true", () => {
    expect(ADAPTERS.agy.acp).toBe(true)
  })

  test("claude does not have acp: true", () => {
    expect(ADAPTERS.claude.acp).not.toBe(true)
  })
})
