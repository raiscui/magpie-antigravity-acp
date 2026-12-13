import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { killTree, oldAgyError, spawnAgy } from "./resolve-agy.mjs"

export const APP_DATA_DIR_NAME = "antigravity-cli"
export const TOOL_GATE_PATH = fileURLToPath(new URL("./tool-gate.mjs", import.meta.url))
export const LOGIN_WAIT_MS = 15 * 60 * 1000
export const LOGIN_START_MS = 30_000
export const LOGIN_FINISH_MS = 60_000

const SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/
const SIGN_IN_LINK = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/
const NO_LOGIN = /Prompts are read only from|unexpected argument "acp|Usage:/
const LAUNCH_DIR_PREFIX = "magpie-agy-acp-launch-"
const STALE_LAUNCH_DIR_MS = 24 * 60 * 60 * 1000
const HOOK_NAME = "magpie-acp-tool-gate"
const MAX_EMAIL = 254
const EMAIL_SHAPE = /^[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/
const LOG_EMAIL_PATTERNS = [
  /OAuth: authenticated successfully as (\S+)/g,
  /applyAuthResult: email=([^,\s]+)/g,
]

const NON_STORE_APPDATA_NAMES = new Set([
  ".",
  "..",
  "conversations",
  "brain",
  "logs",
  "tmp",
  "cache",
  "implicit",
  "browser_recordings",
  "annotations",
  "code_tracker",
  "knowledge",
  "user_settings.pb",
  "installation_id",
  "settings.json",
  "mcp_config.json",
])

let pendingLogin = null

export function stateRoot(env = process.env) {
  const custom = typeof env.AGY_ACP_STATE_DIR === "string" ? env.AGY_ACP_STATE_DIR.trim() : ""
  if (custom) return path.resolve(custom)
  return path.join(os.homedir(), ".local", "state", "magpie-antigravity-acp")
}

export function accountDirOf(accountId, options = {}) {
  if (typeof accountId !== "string" || !SAFE_ACCOUNT_ID.test(accountId)) {
    throw new Error(`Invalid account ID: ${String(accountId)}`)
  }
  return path.join(stateRoot(options.env), "accounts", accountId)
}

export function accountIdFromAuth(auth) {
  if (!auth || typeof auth !== "object") return null
  const metaId = auth.metadata?.agyAccountId ?? auth.agyAccountId
  if (typeof metaId === "string" && SAFE_ACCOUNT_ID.test(metaId)) return metaId
  const key = typeof auth.key === "string" ? auth.key : ""
  if (key.startsWith("agy-acp:")) {
    const id = key.slice("agy-acp:".length)
    if (SAFE_ACCOUNT_ID.test(id)) return id
  }
  return null
}

export function accountDirFromAuth(auth, options = {}) {
  const id = accountIdFromAuth(auth)
  return id ? accountDirOf(id, options) : null
}

export function geminiDirOf(accountDir) {
  return path.join(accountDir, ".gemini")
}

export function appDataDirOf(accountDir) {
  return path.join(accountDir, ".gemini", APP_DATA_DIR_NAME)
}

export function modelsCacheFileOf(accountDir) {
  return path.join(accountDir, "models.json")
}

export function modelSessionFileOf(accountDir) {
  return path.join(accountDir, "model-session.json")
}

export function createAccountDir(options = {}) {
  const id = randomUUID().replace(/-/g, "").slice(0, 16)
  const dir = accountDirOf(id, options)
  fs.mkdirSync(appDataDirOf(dir), { recursive: true, mode: 0o700 })
  return { id, accountDir: dir }
}

export function ensureAccountSubdirs(accountDir) {
  fs.mkdirSync(appDataDirOf(accountDir), { recursive: true, mode: 0o700 })
}

function isNonStoreAppDataName(name) {
  const lower = name.toLowerCase()
  return (
    NON_STORE_APPDATA_NAMES.has(lower) ||
    lower.endsWith(".log") ||
    lower.endsWith(".tmp") ||
    lower.startsWith("cindy-") ||
    lower.startsWith("magpie-")
  )
}

/**
 * Metadata-only check (never reads credential bytes) for non-empty regular files
 * written by `agy` directly inside `<accountDir>/.gemini/antigravity-cli`.
 */
export function snapshotIsolatedStoreFiles(accountDir) {
  const files = new Map()
  const dir = appDataDirOf(accountDir)
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return files
  }
  for (const name of names) {
    if (isNonStoreAppDataName(name)) continue
    try {
      const stat = fs.lstatSync(path.join(dir, name))
      if (stat.isFile() && stat.size > 0) {
        files.set(name, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino })
      }
    } catch {}
  }
  return files
}

export function hasIsolatedStoreFile(accountDir) {
  return snapshotIsolatedStoreFiles(accountDir).size > 0
}

/**
 * Build isolated process env for an account directory without breaking tool managers
 * (`mise`, `asdf`, `volta`, `rustup`, `pyenv`, `rbenv`, `nodenv`) that locate shims from HOME.
 */
export function accountEnv(accountDir, baseEnv = process.env) {
  const realHome = baseEnv.HOME || baseEnv.USERPROFILE || os.homedir()
  const xdgData = baseEnv.XDG_DATA_HOME || path.join(realHome, ".local", "share")
  const xdgConfig = baseEnv.XDG_CONFIG_HOME || path.join(realHome, ".config")
  const xdgCache = baseEnv.XDG_CACHE_HOME || path.join(realHome, ".cache")
  const env = {
    ...baseEnv,
    HOME: accountDir,
    ...(process.platform === "win32" ? { USERPROFILE: accountDir } : {}),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    AGY_CLI_DISABLE_AUTO_UPDATE: baseEnv.AGY_CLI_DISABLE_AUTO_UPDATE || "true",
    MISE_DATA_DIR: baseEnv.MISE_DATA_DIR || path.join(xdgData, "mise"),
    MISE_CONFIG_DIR: baseEnv.MISE_CONFIG_DIR || path.join(xdgConfig, "mise"),
    MISE_CACHE_DIR: baseEnv.MISE_CACHE_DIR || path.join(xdgCache, "mise"),
    ASDF_DATA_DIR: baseEnv.ASDF_DATA_DIR || path.join(realHome, ".asdf"),
    VOLTA_HOME: baseEnv.VOLTA_HOME || path.join(realHome, ".volta"),
    RUSTUP_HOME: baseEnv.RUSTUP_HOME || path.join(realHome, ".rustup"),
    CARGO_HOME: baseEnv.CARGO_HOME || path.join(realHome, ".cargo"),
    PYENV_ROOT: baseEnv.PYENV_ROOT || path.join(realHome, ".pyenv"),
    RBENV_ROOT: baseEnv.RBENV_ROOT || path.join(realHome, ".rbenv"),
    NODENV_ROOT: baseEnv.NODENV_ROOT || path.join(realHome, ".nodenv"),
  }
  return env
}

export function emailFromAgyLog(text) {
  if (typeof text !== "string") return undefined
  for (const pattern of LOG_EMAIL_PATTERNS) {
    let found
    for (const match of text.matchAll(pattern)) found = match[1]
    if (found && found.length <= MAX_EMAIL && EMAIL_SHAPE.test(found)) return found
  }
  return undefined
}

export function fingerprintOf(email) {
  return createHash("sha256").update(`antigravity-google:${email.toLowerCase()}`).digest("hex").slice(0, 32)
}

function lastLine(text) {
  return (
    String(text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  )
}

function stopChild(child) {
  try {
    child.stdin?.end()
  } catch {}
  killTree(child, "SIGTERM")
}

/**
 * Start `agy acp --login` inside the isolated `accountDir`.
 * Resolves with `{ url, finish, cancel }` or `{ error }`.
 */
export function startAgyLogin(agyPath, accountDir, options = {}) {
  ensureAccountSubdirs(accountDir)
  if (pendingLogin) {
    stopChild(pendingLogin)
    pendingLogin = null
  }
  const waitMs = options.waitMs ?? LOGIN_WAIT_MS
  const startMs = options.startMs ?? LOGIN_START_MS
  const finishMs = options.finishMs ?? LOGIN_FINISH_MS
  const env = accountEnv(accountDir, options.env || process.env)
  const beforeFiles = snapshotIsolatedStoreFiles(accountDir)
  const logFile = path.join(accountDir, "login-status.log")

  return new Promise((resolve) => {
    let child
    try {
      const args = [
        "acp",
        "--login",
        "--gemini-dir",
        geminiDirOf(accountDir),
        "--app-data-dir",
        APP_DATA_DIR_NAME,
        "--log-file",
        logFile,
      ]
      child = spawnAgy(agyPath, args, {
        env,
        cwd: os.tmpdir(),
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (err) {
      resolve({ error: `couldn't run agy: ${err.message}` })
      return
    }
    pendingLogin = child
    let out = ""
    let settled = false
    let exited = null
    const waiters = []
    const settle = (value) => {
      if (settled) return
      settled = true
      clearTimeout(startTimer)
      resolve(value)
    }

    const startTimer = setTimeout(() => {
      stopChild(child)
      settle({
        error: `agy didn't print a sign-in link within ${Math.round(startMs / 1000)}s${lastLine(out) ? ` (${lastLine(out)})` : ""}`,
      })
    }, startMs)
    startTimer.unref?.()

    const waitTimer = setTimeout(() => stopChild(child), waitMs)
    waitTimer.unref?.()

    const onData = (data) => {
      out += data
      const link = SIGN_IN_LINK.exec(out)?.[0]
      if (link) settle({ url: link, finish, cancel: () => stopChild(child) })
    }

    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", onData)
    child.stderr?.on("data", onData)
    child.stdin?.on("error", () => {})
    child.on("error", (err) => {
      exited = { code: null, err }
      for (const w of waiters.splice(0)) w()
      settle({ error: `couldn't run agy: ${err.message}` })
    })
    child.on("close", (code) => {
      clearTimeout(waitTimer)
      if (pendingLogin === child) pendingLogin = null
      exited = exited ?? { code }
      for (const w of waiters.splice(0)) w()
      if (NO_LOGIN.test(out) && !SIGN_IN_LINK.test(out)) {
        settle({ error: oldAgyError("", agyPath) })
      } else {
        settle({
          error: `agy exited before printing a sign-in link${lastLine(out) ? `: ${lastLine(out)}` : ""}`,
        })
      }
    })

    async function finish(code, { signal } = {}) {
      const value = String(code ?? "").trim()
      if (!value || /[\r\n]/.test(value)) {
        stopChild(child)
        return { error: "paste the code the sign-in page shows" }
      }
      if (exited) return { error: "this sign-in is over (its link waits 15 minutes); start it again" }
      const before = out.length
      const done = new Promise((r) => waiters.push(r))
      let timer
      const late = new Promise((r) => {
        timer = setTimeout(() => r("late"), finishMs)
        timer.unref?.()
      })
      const onAbort = () => stopChild(child)
      signal?.addEventListener?.("abort", onAbort, { once: true })
      try {
        child.stdin.write(value + "\n")
        if ((await Promise.race([done, late])) === "late") {
          stopChild(child)
          return { error: `agy didn't finish the sign-in within ${Math.round(finishMs / 1000)}s` }
        }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
      }

      let email
      try {
        const logText = fs.readFileSync(logFile, "utf8")
        email = emailFromAgyLog(logText)
      } catch {}
      try {
        fs.rmSync(logFile, { force: true })
      } catch {}

      if (exited.code === 0) {
        const afterFiles = snapshotIsolatedStoreFiles(accountDir)
        let updated = false
        for (const [name, stat] of afterFiles.entries()) {
          const prev = beforeFiles.get(name)
          if (
            !prev ||
            prev.size !== stat.size ||
            prev.mtimeMs !== stat.mtimeMs ||
            prev.ctimeMs !== stat.ctimeMs ||
            prev.ino !== stat.ino
          ) {
            updated = true
            break
          }
        }
        if (!updated && afterFiles.size === 0 && !options.allowEmptyStore) {
          return {
            error:
              "agy signed in, but did not store credentials inside the isolated account directory",
          }
        }
        return { ok: true, ...(email ? { email } : {}) }
      }

      const said = lastLine(out.slice(before)) || lastLine(out)
      if (/invalid_grant/.test(said)) {
        return {
          error: `Google turned the code away: mistyped, used already, or from another sign-in page. Start the sign-in again. (${said})`,
        }
      }
      return { error: said || `agy exited with code ${exited.code}` }
    }
  })
}

export function toolGateCommand(
  allowed,
  { execPath = process.execPath, gate = TOOL_GATE_PATH, platform = process.platform, wrapper } = {},
) {
  if (platform === "win32") {
    if (!wrapper || /["\x00-\x1f\x7f%!&<>()@^|\uD800-\uDFFF]/u.test(wrapper)) {
      throw new Error("invalid Windows hook wrapper path")
    }
    return `"${wrapper}"`
  }
  const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`
  return [execPath, gate, ...allowed].map(quote).join(" ")
}

function windowsToolGate(allowed, { execPath = process.execPath, gate = TOOL_GATE_PATH } = {}) {
  const env = {}
  const quote = (value, variable) => {
    if (/["\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value)) throw new Error("invalid Windows hook argument")
    const argument = value.replace(/\\+$/, "$&$&")
    if (/[^\x20-\x7e]/.test(value)) {
      if (!variable) throw new Error("invalid Windows hook argument")
      env[variable] = argument
      return `"%${variable}%"`
    }
    return `"${argument.replace(/%/g, "%%")}"`
  }
  const args = [
    quote(execPath, "MAGPIE_AGY_HOOK_RUNTIME"),
    quote(gate, "MAGPIE_AGY_HOOK_GATE"),
    ...allowed.map((v) => quote(v)),
  ]
  return { content: `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${args.join(" ")}\r\n`, env }
}

async function writeIfChanged(file, content) {
  const bytes = Buffer.from(content)
  const previous = await fsp.readFile(file).catch((err) => {
    if (err.code !== "ENOENT") throw err
  })
  if (previous?.equals(bytes)) return
  const temporary = `${file}.${randomUUID()}.tmp`
  const handle = await fsp.open(temporary, "wx", 0o600)
  try {
    try {
      await handle.writeFile(bytes)
    } finally {
      await handle.close()
    }
    await fsp.rename(temporary, file)
  } catch (err) {
    await fsp.unlink(temporary).catch(() => {})
    throw err
  }
}

function removeStaleLaunchDirs(tmpRoot) {
  let entries
  try {
    entries = fs.readdirSync(tmpRoot, { withFileTypes: true })
  } catch {
    return
  }
  const cutoff = Date.now() - STALE_LAUNCH_DIR_MS
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(LAUNCH_DIR_PREFIX)) continue
    const dir = path.join(tmpRoot, entry.name)
    try {
      const stat = fs.lstatSync(dir)
      if (stat.mtimeMs < cutoff) removeLaunchDir(dir)
    } catch {}
  }
}

/**
 * Ensure a stable isolated `.gemini` directory inside `accountDir`:
 * - `isolated-gemini/config/.migrated` (empty)
 * - `isolated-gemini/antigravity-cli` symlinked to `<accountDir>/.gemini/antigravity-cli`
 * Keeps paths constant across turns for prompt-cache stability.
 */
export async function ensureIsolatedGeminiDir(accountDir, { platform = process.platform } = {}) {
  ensureAccountSubdirs(accountDir)
  const geminiDir = path.join(accountDir, "isolated-gemini")
  const configDir = path.join(geminiDir, "config")
  await fsp.mkdir(configDir, { recursive: true, mode: 0o700 })
  await writeIfChanged(path.join(configDir, ".migrated"), "")

  const sourceAppData = path.resolve(appDataDirOf(accountDir))
  const linkPath = path.join(geminiDir, APP_DATA_DIR_NAME)
  const linkType = platform === "win32" ? "junction" : "dir"

  let needLink = true
  try {
    const stat = await fsp.lstat(linkPath)
    if (stat.isSymbolicLink()) {
      const target = await fsp.readlink(linkPath)
      if (path.resolve(path.dirname(linkPath), target) === sourceAppData) needLink = false
      else unlinkLink(linkPath)
    } else {
      await fsp.rm(linkPath, { recursive: true, force: true })
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err
  }

  if (needLink) {
    await fsp.symlink(sourceAppData, linkPath, linkType)
  }

  return { geminiDir, appDataDir: APP_DATA_DIR_NAME }
}

/**
 * Prepare a per-session isolated `.gemini` directory:
 * - `.gemini/config/.migrated` (empty) prevents loading user's global MCP servers/plugins/rules
 * - `.gemini/antigravity-cli` symlinked to `<accountDir>/.gemini/antigravity-cli`
 * Leaves agy's native system prompt, default agent, and built-in skills untouched.
 */
export async function prepareIsolatedLaunchDir(
  accountDir,
  { tmpRoot = os.tmpdir(), platform = process.platform } = {},
) {
  ensureAccountSubdirs(accountDir)
  removeStaleLaunchDirs(tmpRoot)
  const launchDir = await fsp.mkdtemp(path.join(tmpRoot, LAUNCH_DIR_PREFIX))
  const geminiDir = path.join(launchDir, ".gemini")
  const configDir = path.join(geminiDir, "config")
  await fsp.mkdir(configDir, { recursive: true, mode: 0o700 })
  await writeIfChanged(path.join(configDir, ".migrated"), "")

  const sourceAppData = path.resolve(appDataDirOf(accountDir))
  const linkPath = path.join(geminiDir, APP_DATA_DIR_NAME)
  const linkType = platform === "win32" ? "junction" : "dir"
  await fsp.symlink(sourceAppData, linkPath, linkType)

  return {
    launchDir,
    geminiDir,
    appDataDir: APP_DATA_DIR_NAME,
    cleanup: () => removeLaunchDir(launchDir),
  }
}

/**
 * Ensure `<cwd>/.agents/hooks.json` installs the fail-closed `PreToolUse` tool gate
 * without creating `AGENTS.md`, `.agents/skills.json`, or custom `.agents/agents/`.
 */
export async function ensureWorkspaceHooks(
  cwd,
  { allowedTools = ["mcp_magpie_*"], platform = process.platform, execPath } = {},
) {
  await fsp.mkdir(cwd, { recursive: true, mode: 0o700 })
  const agentsDir = path.join(cwd, ".agents")
  await fsp.mkdir(agentsDir, { recursive: true, mode: 0o700 })

  await fsp.rm(path.join(cwd, "AGENTS.md"), { force: true }).catch(() => {})
  await fsp.rm(path.join(agentsDir, "skills.json"), { force: true }).catch(() => {})
  await fsp.rm(path.join(agentsDir, "agents"), { recursive: true, force: true }).catch(() => {})

  const allowed = Array.isArray(allowedTools) ? allowedTools : []
  const wrapper = path.join(agentsDir, "tool-gate.cmd")
  const command = toolGateCommand(allowed, { execPath, gate: TOOL_GATE_PATH, platform, wrapper })
  let hookEnv
  if (platform === "win32") {
    const batch = windowsToolGate(allowed, { execPath })
    await writeIfChanged(wrapper, batch.content)
    hookEnv = batch.env
  } else {
    await fsp.rm(wrapper, { force: true }).catch(() => {})
  }

  const hooks = {
    [HOOK_NAME]: {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 10 }] }],
    },
  }
  await writeIfChanged(path.join(agentsDir, "hooks.json"), JSON.stringify(hooks, null, 2) + "\n")

  return { hookEnv }
}

function unlinkLink(link) {
  try {
    fs.unlinkSync(link)
  } catch {
    fs.rmdirSync(link)
  }
}

/**
 * Unlink every symlink/junction inside `dir` BEFORE any recursive delete so the
 * real `<accountDir>/.gemini/antigravity-cli` is never touched.
 */
export function detachLinks(dir) {
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch (err) {
    if (err && err.code === "ENOENT") return
    throw err
  }
  for (const name of entries) {
    const entry = path.join(dir, name)
    let stat
    try {
      stat = fs.lstatSync(entry)
    } catch (err) {
      if (err && err.code === "ENOENT") continue
      throw err
    }
    if (stat.isSymbolicLink()) unlinkLink(entry)
    else if (stat.isDirectory()) detachLinks(entry)
  }
}

export function removeLaunchDir(dir) {
  if (!dir) return
  try {
    let stat
    try {
      stat = fs.lstatSync(dir)
    } catch (err) {
      if (err && err.code === "ENOENT") return
      throw err
    }
    if (stat.isSymbolicLink()) {
      unlinkLink(dir)
      return
    }
    detachLinks(dir)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // Best-effort cleanup of temp launch dir
  }
}
