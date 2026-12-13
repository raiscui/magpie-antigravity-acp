import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  accountDirOf,
  accountEnv,
  appDataDirOf,
  createAccountDir,
  ensureIsolatedGeminiDir,
  ensureWorkspaceHooks,
  hasIsolatedStoreFile,
  prepareIsolatedLaunchDir,
  TOOL_GATE_PATH,
} from "../src/accounts.mjs"
import { allowOptionId, isAllowedMcpPermission } from "../src/acp-client.mjs"
import { acpArgsFor, findAgy, parseVersion, versionAtLeast } from "../src/resolve-agy.mjs"

test("versionAtLeast and parseVersion parse semver correctly", () => {
  assert.equal(parseVersion("agy 1.5.30\n"), "1.5.30")
  assert.equal(versionAtLeast("1.5.30", [1, 5, 19]), true)
  assert.equal(versionAtLeast("1.5.19", [1, 5, 19]), true)
  assert.equal(versionAtLeast("1.5.18", [1, 5, 19]), false)
  assert.equal(versionAtLeast("1.6.0-beta.1", [1, 5, 26]), true)
  assert.equal(versionAtLeast("bad", [1, 5, 19]), false)
})

test("acpArgsFor uses useG1Credits setting, permissions, and isolated gemini-dir", () => {
  const args = acpArgsFor({
    geminiDir: "/tmp/acc/.gemini",
    logFile: "/tmp/log.txt",
    useG1Credits: false,
    trustedWorkspaces: ["/tmp/ws"],
    allowMcpServers: ["magpie"],
  })
  assert.deepEqual(args, [
    "--settings",
    '{"useG1Credits":false,"trustedWorkspaces":["/tmp/ws"],"permissions":{"allow":["mcp(magpie/*)"]}}',
    "acp",
    "--disable-telemetry",
    "--gemini-dir",
    "/tmp/acc/.gemini",
    "--app-data-dir",
    "antigravity-cli",
    "--log-file",
    "/tmp/log.txt",
  ])
})

test("isAllowedMcpPermission approves only configured MCP servers", () => {
  const options = [
    { optionId: "allow_once", kind: "allow_once" },
    { optionId: "reject_once", kind: "reject_once" },
  ]
  assert.equal(
    isAllowedMcpPermission({ toolCall: { title: "mcp(magpie/read)" }, options }, ["magpie"]),
    true,
  )
  assert.equal(
    isAllowedMcpPermission({ toolCall: { name: "mcp_magpie_bash" }, options }, ["magpie"]),
    true,
  )
  assert.equal(
    isAllowedMcpPermission({ toolCall: { name: "read_file", title: "read_file" }, options }, ["magpie"]),
    false,
  )
  assert.equal(allowOptionId({ options }), "allow_once")
})

test("findAgy respects AGY_PATH when executable", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "find-agy-test-"))
  try {
    const fakeBin = path.join(tmp, "agy")
    fs.writeFileSync(fakeBin, "#!/bin/sh\necho 1.5.30\n", { mode: 0o755 })
    assert.equal(findAgy({ env: { AGY_PATH: fakeBin }, platform: "posix" }), fakeBin)
    assert.equal(findAgy({ env: { AGY_PATH: path.join(tmp, "missing") }, platform: "posix" }), null)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("isolated account dir and launch cleanup never touch symlinked credential files", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-state-"))
  const env = { ...process.env, AGY_ACP_STATE_DIR: stateDir }
  const orig = process.env.AGY_ACP_STATE_DIR
  process.env.AGY_ACP_STATE_DIR = stateDir
  try {
    const { id, accountDir } = createAccountDir({ env })
    assert.equal(accountDir, accountDirOf(id, { env }))
    assert.equal(hasIsolatedStoreFile(accountDir), false)

    // Write a simulated OAuth token file inside the isolated account store.
    const storeFile = path.join(appDataDirOf(accountDir), "oauth_creds.json")
    fs.writeFileSync(storeFile, '{"token":"secret-isolated"}\n', { mode: 0o600 })
    assert.equal(hasIsolatedStoreFile(accountDir), true)

    const isolated = await ensureIsolatedGeminiDir(accountDir)
    assert.equal(fs.existsSync(path.join(isolated.geminiDir, "config", ".migrated")), true)
    assert.equal(fs.lstatSync(path.join(isolated.geminiDir, "antigravity-cli")).isSymbolicLink(), true)

    const launch = await prepareIsolatedLaunchDir(accountDir)

    assert.equal(fs.existsSync(path.join(launch.geminiDir, "config", ".migrated")), true)
    assert.equal(fs.existsSync(path.join(launch.launchDir, "AGENTS.md")), false)
    assert.equal(fs.existsSync(path.join(launch.launchDir, ".agents", "skills.json")), false)
    assert.equal(fs.lstatSync(path.join(launch.geminiDir, "antigravity-cli")).isSymbolicLink(), true)

    const ws = path.join(accountDir, "workspace")
    fs.mkdirSync(ws, { recursive: true })
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "stale")
    fs.mkdirSync(path.join(ws, ".agents"), { recursive: true })
    fs.writeFileSync(path.join(ws, ".agents", "skills.json"), "{}")
    await ensureWorkspaceHooks(ws, { allowedTools: ["mcp_magpie_*"] })
    assert.equal(fs.existsSync(path.join(ws, ".agents", "hooks.json")), true)
    assert.equal(fs.existsSync(path.join(ws, "AGENTS.md")), false)
    assert.equal(fs.existsSync(path.join(ws, ".agents", "skills.json")), false)

    // Cleanup launch dir must preserve the real isolated credential file!
    launch.cleanup()
    assert.equal(fs.existsSync(launch.launchDir), false)
    assert.equal(fs.readFileSync(storeFile, "utf8"), '{"token":"secret-isolated"}\n')

    const isolatedEnv = accountEnv(accountDir, { HOME: "/Users/example", PATH: "/usr/bin" })
    assert.equal(isolatedEnv.HOME, accountDir)
    assert.equal(isolatedEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1")
    assert.ok(isolatedEnv.SSH_CONNECTION)
    assert.equal(isolatedEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "true")
    assert.equal(isolatedEnv.MISE_DATA_DIR, "/Users/example/.local/share/mise")
  } finally {
    if (orig === undefined) delete process.env.AGY_ACP_STATE_DIR
    else process.env.AGY_ACP_STATE_DIR = orig
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test("tool-gate.mjs fails closed and allows only exact or wildcard matches", () => {
  const runGate = (allowed, stdinText) => {
    const res = spawnSync(process.execPath, [TOOL_GATE_PATH, ...allowed], {
      input: stdinText,
      encoding: "utf8",
    })
    assert.equal(res.status, 0)
    return JSON.parse(res.stdout)
  }

  assert.equal(runGate(["mcp_magpie_*"], JSON.stringify({ toolCall: { name: "mcp_magpie_weather" } })).decision, "allow")
  assert.equal(runGate(["exact_tool"], JSON.stringify({ toolCall: { name: "exact_tool" } })).decision, "allow")
  assert.equal(runGate(["mcp_magpie_*"], JSON.stringify({ toolCall: { name: "run_command" } })).decision, "deny")
  assert.equal(runGate([], JSON.stringify({ toolCall: { name: "mcp_magpie_weather" } })).decision, "deny")
  assert.equal(runGate(["mcp_magpie_*"], "not-json").decision, "deny")

  // Lazy MCP dispatch fail-closed checks
  assert.equal(
    runGate(
      ["mcp_magpie_*"],
      JSON.stringify({ toolCall: { name: "call_mcp_tool", input: { ServerName: "magpie", ToolName: "read" } } }),
    ).decision,
    "allow",
  )
  assert.equal(
    runGate(
      ["mcp_magpie_*"],
      JSON.stringify({ toolCall: { name: "call_mcp_tool", rawInput: { ServerName: "other", ToolName: "read" } } }),
    ).decision,
    "deny",
  )
  assert.equal(
    runGate(["mcp_magpie_*"], JSON.stringify({ toolCall: { name: "call_mcp_tool", input: {} } })).decision,
    "deny",
  )
  assert.equal(
    runGate(
      ["mcp_magpie_*"],
      JSON.stringify({ toolCall: { name: "call_mcp_tool", input: { ServerName: "magpie", server_name: "other" } } }),
    ).decision,
    "deny",
  )
  assert.equal(
    runGate(
      [],
      JSON.stringify({ toolCall: { name: "call_mcp_tool", input: { ServerName: "magpie", ToolName: "read" } } }),
    ).decision,
    "deny",
  )
})
