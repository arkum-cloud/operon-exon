import { describe, expect, test } from "bun:test"
import { liveTailLine, toolOutputKind } from "./tool-output-format"

describe("toolOutputKind", () => {
  test("empty string is text", () => {
    expect(toolOutputKind("")).toBe("text")
  })

  test("whitespace-only is text", () => {
    expect(toolOutputKind("   \n\t  ")).toBe("text")
  })

  test("JSON empty object is text", () => {
    expect(toolOutputKind("{}")).toBe("text")
  })

  test("JSON object is text", () => {
    expect(toolOutputKind('{"key": "value", "count": 3}')).toBe("text")
  })

  test("JSON empty array is text", () => {
    expect(toolOutputKind("[]")).toBe("text")
  })

  test("JSON array of values is text", () => {
    expect(toolOutputKind("[1, 2, 3]")).toBe("text")
  })

  test("JSON array of objects is text", () => {
    expect(toolOutputKind('[{"a": 1}, {"b": 2}]')).toBe("text")
  })

  test("plain prose is text", () => {
    expect(toolOutputKind("No files found in directory.")).toBe("text")
  })

  test("invalid JSON starting with { is text when no other markers present", () => {
    expect(toolOutputKind("{ not valid json")).toBe("text")
  })

  test("code fence line is markdown", () => {
    expect(toolOutputKind("```typescript\nconst x = 1\n```")).toBe("markdown")
  })

  test("ATX h1 heading is markdown", () => {
    expect(toolOutputKind("# Title\n\nSome body.")).toBe("markdown")
  })

  test("ATX h3 heading is markdown", () => {
    expect(toolOutputKind("### Section\n\nBody text.")).toBe("markdown")
  })

  test("table row is markdown", () => {
    expect(toolOutputKind("| Name | Value |\n| ---- | ----- |")).toBe("markdown")
  })

  test("dash list marker is markdown", () => {
    expect(toolOutputKind("- item one\n- item two")).toBe("markdown")
  })

  test("asterisk list marker is markdown", () => {
    expect(toolOutputKind("* item")).toBe("markdown")
  })

  test("plus list marker is markdown", () => {
    expect(toolOutputKind("+ item")).toBe("markdown")
  })

  test("ordered list marker is markdown", () => {
    expect(toolOutputKind("1. First\n2. Second")).toBe("markdown")
  })

  test("bold inline marker is markdown", () => {
    expect(toolOutputKind("The result was **success**.")).toBe("markdown")
  })

  test("multi-line output with one markdown heading in the middle", () => {
    expect(toolOutputKind("Plain line.\n## Section\nMore plain text.")).toBe("markdown")
  })
})

describe("liveTailLine", () => {
  test("returns undefined for empty string", () => {
    expect(liveTailLine("")).toBeUndefined()
  })

  test("returns undefined for all-whitespace string", () => {
    expect(liveTailLine("   \n\t  \n")).toBeUndefined()
  })

  test("returns the last non-empty line", () => {
    expect(liveTailLine("first line\nsecond line")).toBe("second line")
  })

  test("skips trailing empty lines", () => {
    expect(liveTailLine("first\nsecond\n\n")).toBe("second")
  })

  test("collapses internal whitespace", () => {
    expect(liveTailLine("line with   many   spaces")).toBe("line with many spaces")
  })

  test("returns the line unchanged when at or below max", () => {
    expect(liveTailLine("hello", 10)).toBe("hello")
    expect(liveTailLine("hello", 5)).toBe("hello")
  })

  test("truncates with leading ellipsis when over max, keeping the end within max", () => {
    const result = liveTailLine("abcdefghij", 5)
    expect(result).toBe("…ghij")
    expect(result!.length).toBe(5)
  })

  test("picks the last non-empty line from multi-line text", () => {
    expect(liveTailLine("alpha\nbeta\ngamma")).toBe("gamma")
  })

  test("uses default cap of 160", () => {
    const long = "x".repeat(200)
    const result = liveTailLine(long)
    expect(result).toBe("…" + "x".repeat(159))
    expect(result!.length).toBe(160)
  })
})
