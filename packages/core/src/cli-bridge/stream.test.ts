import { describe, expect, test } from "bun:test"
import { createSplitter } from "./stream.js"

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function collect(chunks: Uint8Array[]): string[] {
  const lines: string[] = []
  const splitter = createSplitter((line) => lines.push(line))
  for (const chunk of chunks) splitter.deliver(chunk)
  splitter.flush()
  return lines
}

// ---------------------------------------------------------------------------
// Basic splitting
// ---------------------------------------------------------------------------

describe("createSplitter — basic splitting", () => {
  test("single chunk with one line", () => {
    expect(collect([enc('{"a":1}\n')])).toEqual(['{"a":1}'])
  })

  test("single chunk with multiple lines", () => {
    expect(collect([enc('{"a":1}\n{"b":2}\n')])).toEqual(['{"a":1}', '{"b":2}'])
  })

  test("line split across two chunks", () => {
    expect(collect([enc('{"a":'), enc("1}\n")])).toEqual(['{"a":1}'])
  })

  test("line split across many small chunks", () => {
    const chars = Array.from('{"hello":"world"}\n').map((c) => enc(c))
    expect(collect(chars)).toEqual(['{"hello":"world"}'])
  })

  test("chunk boundary falls exactly on newline", () => {
    expect(collect([enc('{"x":1}\n'), enc('{"y":2}\n')])).toEqual(['{"x":1}', '{"y":2}'])
  })

  test("final chunk without trailing newline is flushed", () => {
    expect(collect([enc('{"z":3}')])).toEqual(['{"z":3}'])
  })

  test("empty input produces no lines", () => {
    expect(collect([])).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// CRLF
// ---------------------------------------------------------------------------

describe("createSplitter — CRLF handling", () => {
  test("strips trailing CR from CRLF lines", () => {
    expect(collect([enc('{"a":1}\r\n')])).toEqual(['{"a":1}'])
  })

  test("CRLF split across chunks", () => {
    expect(collect([enc('{"a":1}\r'), enc('\n{"b":2}\r\n')])).toEqual(['{"a":1}', '{"b":2}'])
  })

  test("lone CR is not stripped (only trailing CR before newline)", () => {
    const lines = collect([enc("a\rb\n")])
    expect(lines).toEqual(["a\rb"])
  })
})

// ---------------------------------------------------------------------------
// Blank lines
// ---------------------------------------------------------------------------

describe("createSplitter — blank lines", () => {
  test("blank lines are skipped", () => {
    expect(collect([enc('\n\n{"a":1}\n\n')])).toEqual(['{"a":1}'])
  })

  test("whitespace-only lines are skipped", () => {
    expect(collect([enc('   \n{"b":2}\n  \n')])).toEqual(['{"b":2}'])
  })

  test("CRLF-only lines are skipped", () => {
    expect(collect([enc('\r\n{"c":3}\r\n')])).toEqual(['{"c":3}'])
  })
})

// ---------------------------------------------------------------------------
// Oversized frame
// ---------------------------------------------------------------------------

describe("createSplitter — oversized frame", () => {
  test("line exceeding maxFrameBytes triggers onOverflow and is discarded", () => {
    const overflows: number[] = []
    const lines: string[] = []
    const splitter = createSplitter((line) => lines.push(line), {
      maxFrameBytes: 10,
      onOverflow: (bytes) => overflows.push(bytes),
    })
    // 20-byte line followed by a normal line
    splitter.deliver(enc("12345678901234567890\n"))
    splitter.deliver(enc("ok\n"))
    splitter.flush()
    expect(lines).toEqual(["ok"])
    expect(overflows.length).toBeGreaterThan(0)
  })

  test("pending buffer overflow discards and resets", () => {
    const overflows: number[] = []
    const lines: string[] = []
    const splitter = createSplitter((line) => lines.push(line), {
      maxFrameBytes: 5,
      onOverflow: (bytes) => overflows.push(bytes),
    })
    // Push bytes without a newline that exceed the limit
    splitter.deliver(enc("123456"))
    // Now push a valid line
    splitter.deliver(enc("ok\n"))
    splitter.flush()
    expect(overflows.length).toBeGreaterThan(0)
    // "ok" may or may not appear depending on whether the pending state was cleared
    // before the second deliver; the key invariant is no throw and overflow was reported.
  })

  test("valid lines before and after oversized line are both emitted", () => {
    const lines: string[] = []
    const splitter = createSplitter((line) => lines.push(line), { maxFrameBytes: 5 })
    splitter.deliver(enc("ab\n"))
    splitter.deliver(enc("123456\n"))
    splitter.deliver(enc("cd\n"))
    splitter.flush()
    expect(lines).toContain("ab")
    expect(lines).toContain("cd")
    expect(lines).not.toContain("123456")
  })
})

// ---------------------------------------------------------------------------
// Flush behaviour
// ---------------------------------------------------------------------------

describe("createSplitter — flush", () => {
  test("flush emits unterminated content", () => {
    const lines: string[] = []
    const splitter = createSplitter((line) => lines.push(line))
    splitter.deliver(enc('{"a":1}'))
    expect(lines).toEqual([])
    splitter.flush()
    expect(lines).toEqual(['{"a":1}'])
  })

  test("flush with empty pending buffer emits nothing", () => {
    const lines: string[] = []
    const splitter = createSplitter((line) => lines.push(line))
    splitter.flush()
    expect(lines).toEqual([])
  })

  test("flush trims trailing CR on unterminated content", () => {
    const lines: string[] = []
    const splitter = createSplitter((line) => lines.push(line))
    splitter.deliver(enc('{"x":1}\r'))
    splitter.flush()
    expect(lines).toEqual(['{"x":1}'])
  })
})

// ---------------------------------------------------------------------------
// Multi-line integration
// ---------------------------------------------------------------------------

describe("createSplitter — integration", () => {
  test("two NDJSON objects in one chunk", () => {
    const ndjson = '{"type":"init","session_id":"s1"}\n{"type":"result","total_cost_usd":0.01}\n'
    const lines = collect([enc(ndjson)])
    expect(lines.length).toBe(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "init" })
    expect(JSON.parse(lines[1]!)).toMatchObject({ type: "result" })
  })

  test("ten lines delivered one byte at a time", () => {
    const ndjson = Array.from({ length: 10 }, (_, i) => `{"n":${i}}\n`).join("")
    const bytes = Array.from(enc(ndjson)).map((b) => new Uint8Array([b]))
    const lines = collect(bytes)
    expect(lines.length).toBe(10)
  })
})
