import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

export const MCP_SERVER_NAME = "clibridge"

export const PERMISSION_MCP_SOURCE: string = `
"use strict";
const http = require("node:http");
const readline = require("node:readline");

const url = process.env.CLI_BRIDGE_PERM_URL || "";
const token = process.env.CLI_BRIDGE_PERM_TOKEN || "";
const runId = process.env.CLI_BRIDGE_RUN_ID || "";
const conversationId = process.env.CLI_BRIDGE_CONV_ID || "";

function sendLine(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendResponse(id, result) {
  sendLine({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendLine({ jsonrpc: "2.0", id, error: { code, message } });
}

function postPermission(body) {
  return new Promise(function(resolve) {
    if (!url) {
      resolve({ error: "no broker url configured" });
      return;
    }
    let parsed;
    try {
      parsed = new URL(url + "/permission");
    } catch (e) {
      resolve({ error: "invalid broker url: " + String(e) });
      return;
    }
    const payload = JSON.stringify(body);
    const opts = {
      hostname: parsed.hostname,
      port: parseInt(parsed.port || "80", 10),
      path: "/permission",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        "x-cli-bridge-token": token,
      },
    };
    let finished = false;
    function done(val) {
      if (finished) return;
      finished = true;
      resolve(val);
    }
    const req = http.request(opts, function(res) {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", function(c) { raw += c; });
      res.on("end", function() {
        if (res.statusCode !== 200) {
          done({ error: "broker returned " + res.statusCode });
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          done(parsed);
        } catch (e) {
          done({ error: "invalid json from broker" });
        }
      });
      res.on("error", function(e) { done({ error: String(e) }); });
    });
    req.on("error", function(e) { done({ error: String(e) }); });
    const timer = setTimeout(function() {
      req.destroy();
      done({ error: "broker request timed out" });
    }, 15 * 60 * 1000);
    if (timer.unref) timer.unref();
    req.write(payload);
    req.end();
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", function(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (e) {
    return;
  }
  if (typeof msg !== "object" || msg === null) return;
  const id = msg.id !== undefined ? msg.id : null;
  const method = typeof msg.method === "string" ? msg.method : "";
  const params = (typeof msg.params === "object" && msg.params !== null) ? msg.params : {};

  if (method === "notifications/initialized") {
    return;
  }

  if (id === null) {
    return;
  }

  if (method === "server/discover") {
    sendResponse(id, {});
    return;
  }

  if (method === "ping") {
    sendResponse(id, {});
    return;
  }

  if (method === "initialize") {
    sendResponse(id, {
      protocolVersion: params.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "clibridge", version: "0.1.0" },
    });
    return;
  }

  if (method === "tools/list") {
    sendResponse(id, {
      tools: [
        {
          name: "approve",
          description: "Ask a human whether a tool call should be allowed or denied.",
          inputSchema: { type: "object", additionalProperties: true },
        },
      ],
    });
    return;
  }

  if (method === "tools/call") {
    if (params.name !== "approve") {
      sendError(id, -32602, "unknown tool: " + params.name);
      return;
    }
    const args = (typeof params.arguments === "object" && params.arguments !== null) ? params.arguments : {};
    const toolName = typeof args.tool_name === "string" ? args.tool_name : "";
    const toolInput = args.input !== undefined ? args.input : {};
    const toolUseId = typeof args.tool_use_id === "string" ? args.tool_use_id : undefined;

    postPermission({ token, runId, conversationId, tool: toolName, input: toolInput, toolUseId }).then(function(result) {
      let decision = (result && typeof result.decision === "string") ? result.decision : "deny";
      let content;
      if (decision === "allow" || decision === "always") {
        content = [{ type: "text", text: JSON.stringify({ behavior: "allow" }) }];
      } else {
        const msg = (result && result.error) ? String(result.error) : "refusé depuis le panneau cli-bridge";
        content = [{ type: "text", text: JSON.stringify({ behavior: "deny", message: msg }) }];
      }
      sendResponse(id, { content });
    }).catch(function(e) {
      const content = [{ type: "text", text: JSON.stringify({ behavior: "deny", message: String(e) }) }];
      sendResponse(id, { content });
    });
    return;
  }

  sendResponse(id, {});
});

rl.on("close", function() {
  process.exit(0);
});
`.trimStart()

/** Writes `permission-mcp.cjs` to `dir` only when the bytes differ. Returns the destination path. */
export function ensurePermissionMcp(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const dest = path.join(dir, "permission-mcp.cjs")
  let write = true
  if (existsSync(dest)) {
    try {
      if (readFileSync(dest, "utf8") === PERMISSION_MCP_SOURCE) write = false
    } catch {}
  }
  if (write) {
    writeFileSync(dest, PERMISSION_MCP_SOURCE, { mode: 0o600 })
    try {
      chmodSync(dest, 0o600)
    } catch {}
  }
  return dest
}

/** True when `candidate` is a JavaScript runtime that can execute a `.cjs` entry directly. */
function isJsRuntime(candidate: string): boolean {
  const base = candidate.split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, "")
  return base === "node" || base === "bun"
}

const defaultWhich = (name: string): string | null => Bun.which(name)

/**
 * Resolves the executable the MCP shim runs under.
 *
 * `execPath` is the running binary. Under `bun` or `node` it is a JS runtime and can run the `.cjs`
 * shim directly. In the shipped binary it is the compiled CLI (`exon`), which parses the shim path as
 * a directory ("No directory or command named …"): the MCP server never starts, and every tool call of
 * a non-`full` turn fails instead of being approved. So a compiled executable is replaced by `node`,
 * then `bun`, from `PATH`. Returns `undefined` when neither exists, which makes the caller drop the
 * approval config and run with the plain permission mode.
 */
export function resolvePermissionRuntime(
  execPath: string,
  which: (name: string) => string | null = defaultWhich,
): string | undefined {
  if (isJsRuntime(execPath)) return execPath
  return which("node") ?? which("bun") ?? undefined
}

/**
 * Writes an MCP config JSON pointing to `scriptPath` and returns the config file path.
 *
 * Throws when no JS runtime can be resolved, so the caller keeps the plain permission mode instead of
 * writing a config that the CLI cannot start.
 */
export function ensureMcpConfig(
  dir: string,
  scriptPath: string,
  execPath: string,
  which: (name: string) => string | null = defaultWhich,
): string {
  const command = resolvePermissionRuntime(execPath, which)
  if (command === undefined) throw new Error("no node or bun on PATH to run the permission shim")
  mkdirSync(dir, { recursive: true })
  const dest = path.join(dir, "mcp-permission.json")
  writeFileSync(dest, JSON.stringify({ mcpServers: { clibridge: { command, args: [scriptPath] } } }, null, 2))
  return dest
}
