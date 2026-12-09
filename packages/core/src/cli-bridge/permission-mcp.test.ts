import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ensureMcpConfig, resolvePermissionRuntime } from "./permission-mcp.js"

function fakeWhich(found: Record<string, string | null>): (name: string) => string | null {
  return (name) => found[name] ?? null
}

describe("resolvePermissionRuntime", () => {
  test("keeps a JS runtime as-is", () => {
    expect(resolvePermissionRuntime("/usr/bin/node", () => null)).toBe("/usr/bin/node")
    expect(resolvePermissionRuntime("/home/u/.bun/bin/bun", () => null)).toBe("/home/u/.bun/bin/bun")
    expect(resolvePermissionRuntime("C:\\Program Files\\nodejs\\node.exe", () => null)).toBe(
      "C:\\Program Files\\nodejs\\node.exe",
    )
  })

  test("replaces a compiled executable with node, then bun", () => {
    expect(
      resolvePermissionRuntime(
        "/home/u/.opencode/bin/exon",
        fakeWhich({ node: "/usr/bin/node", bun: "/usr/bin/bun" }),
      ),
    ).toBe("/usr/bin/node")
    expect(resolvePermissionRuntime("/home/u/.opencode/bin/exon", fakeWhich({ bun: "/usr/bin/bun" }))).toBe(
      "/usr/bin/bun",
    )
  })

  test("returns undefined when no runtime is on PATH", () => {
    expect(resolvePermissionRuntime("/home/u/.opencode/bin/exon", () => null)).toBeUndefined()
  })
})

describe("ensureMcpConfig", () => {
  test("writes the resolved runtime, never the compiled executable", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cli-bridge-test-"))
    const dest = ensureMcpConfig(
      dir,
      path.join(dir, "permission-mcp.cjs"),
      "/home/u/.opencode/bin/exon",
      fakeWhich({ node: "/usr/bin/node" }),
    )
    const config = JSON.parse(readFileSync(dest, "utf8")) as {
      mcpServers: { clibridge: { command: string; args: string[] } }
    }
    expect(config.mcpServers.clibridge.command).toBe("/usr/bin/node")
    expect(config.mcpServers.clibridge.args).toEqual([path.join(dir, "permission-mcp.cjs")])
  })

  test("throws when no runtime exists, so the caller drops the approval config", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cli-bridge-test-"))
    expect(() => ensureMcpConfig(dir, "shim.cjs", "/home/u/.opencode/bin/exon", () => null)).toThrow(
      "no node or bun on PATH",
    )
  })
})
