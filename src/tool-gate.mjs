// Fail-closed PreToolUse hook for agy's default agent.
// Receives the tool call payload as JSON on stdin and compares toolCall.name
// against allowed patterns in process.argv.slice(2) (exact or trailing * prefix).
// For lazy MCP dispatch tools (call_mcp_tool, list_resources, read_resource),
// verifies the single ServerName parameter maps to an allowed `mcp_<server>_*` prefix.
import fs from "node:fs"

const LAZY_MCP_TOOLS = new Set(["call_mcp_tool", "list_resources", "read_resource"])

function matchesAllowed(name, allowed) {
  return (
    Boolean(name) &&
    allowed.some((pattern) =>
      pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
    )
  )
}

function lazyMcpServerName(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  const keys = Object.keys(args).filter((k) => /^server_?name$/i.test(k))
  if (keys.length !== 1 || keys[0].toLowerCase() !== "servername") return null
  const server = args[keys[0]]
  return typeof server === "string" && /^[A-Za-z0-9._-]+$/.test(server) ? server : null
}

const allowed = process.argv.slice(2)
let name = ""
let toolInput = null
try {
  const payload = JSON.parse(fs.readFileSync(0, "utf8"))
  const tc = payload?.toolCall
  if (typeof tc?.name === "string") name = tc.name
  toolInput = tc?.input ?? tc?.rawInput ?? tc?.args ?? null
} catch {}

let ok = matchesAllowed(name, allowed)
if (!ok && LAZY_MCP_TOOLS.has(name)) {
  const server = lazyMcpServerName(toolInput)
  if (server) {
    const normalized = server.replace(/[^A-Za-z0-9_-]/g, "_").toLowerCase()
    ok =
      matchesAllowed(`mcp_${server}_`, allowed) ||
      matchesAllowed(`mcp_${normalized}_`, allowed)
  }
}

process.stdout.write(
  JSON.stringify(
    ok
      ? { decision: "allow" }
      : {
          decision: "deny",
          reason: `${name || "This tool"} is turned off in this session. Use only the tools you were given.`,
        },
  ),
)
