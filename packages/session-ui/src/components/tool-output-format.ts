/**
 * Returns the last non-empty line of `text`, whitespace-collapsed, capped at `max` chars.
 * When the collapsed line exceeds `max`, the beginning is replaced with a leading "…".
 * Returns `undefined` for empty or all-whitespace input.
 */
export function liveTailLine(text: string, max = 160): string | undefined {
  const lines = text.split(/\r?\n/)

  for (let i = lines.length - 1; i >= 0; i--) {
    const collapsed = lines[i].replace(/\s+/g, " ").trim()

    if (collapsed.length === 0) continue

    if (collapsed.length <= max) return collapsed

    return "…" + collapsed.slice(collapsed.length - (max - 1))
  }

  return undefined
}

/** Determines whether a tool's output string should be rendered as Markdown or plain text. */
export function toolOutputKind(output: string): "markdown" | "text" {
  if (!output.trim()) return "text"

  const trimmed = output.trim()

  // JSON objects and arrays must never reach the Markdown renderer. Text that starts with `{` or `[` can only parse
  // into an object or an array, so a successful parse is enough: there is no scalar to tell apart.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed)

      return "text"
    } catch {
      // Invalid JSON: fall through to Markdown heuristics.
    }
  }

  for (const line of output.split("\n")) {
    if (/^```/.test(line)) return "markdown"

    if (/^#{1,6} /.test(line)) return "markdown"
    // Table row: trimmed line starts and ends with |
    const trimmedLine = line.trim()

    if (trimmedLine.startsWith("|") && trimmedLine.endsWith("|") && trimmedLine.length > 1) return "markdown"

    // List markers at start of line (optionally indented)
    if (/^[ \t]*[-*+] /.test(line)) return "markdown"

    if (/^[ \t]*\d+\. /.test(line)) return "markdown"
  }

  if (output.includes("**")) return "markdown"

  return "text"
}
