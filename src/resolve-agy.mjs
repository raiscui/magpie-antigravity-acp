import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const INSTALL_PAGE = "https://antigravity.google"
export const MIN_AGY_VERSION = Object.freeze([1, 5, 19])
export const USAGE_SUBCOMMAND_MIN_VERSION = Object.freeze([1, 5, 22])
export const LAZY_MCP_MIN_VERSION = Object.freeze([1, 5, 26])

export const SESSION_SETTINGS = JSON.stringify({ useG1Credits: false })

const VERSION_TIMEOUT_MS = 10_000
const MAX_CAPTURE_BYTES = 64 * 1024
const SAFE_ARG = /^[A-Za-z0-9._=-]+$/
const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat"]
const MAX_NVM_VERSIONS = 16

const versionCache = new Map()

function isFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function isExecutable(file, platform = process.platform) {
  if (!isFile(file)) return false
  if (platform === "win32") return true
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function envGet(env, name, win) {
  if (!win) return typeof env[name] === "string" ? env[name] : undefined
  const upper = name.toUpperCase()
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && typeof env[key] === "string") return env[key]
  }
  return undefined
}

export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(typeof text === "string" ? text : "")
  if (!match) return null
  return match[0]
}

export function versionAtLeast(version, min) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(typeof version === "string" ? version : "")
  if (!match) return false
  for (let i = 0; i < 3; i += 1) {
    const part = Number(match[i + 1])
    if (part !== min[i]) return part > min[i]
  }
  return true
}

function resolveCandidate(dir, win) {
  if (!dir) return null
  if (!win) {
    const candidate = path.posix.join(dir, "agy")
    return isExecutable(candidate, "posix") ? candidate : null
  }
  for (const ext of WINDOWS_EXTENSIONS) {
    const candidate = path.win32.join(dir, `agy${ext}`)
    if (isExecutable(candidate, "win32")) return candidate
  }
  return null
}

function nvmBinDirs(home, win) {
  const root = path.join(home, ".nvm", "versions", "node")
  if (!isDirectory(root)) return []
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .slice(0, MAX_NVM_VERSIONS)
    .map((ver) => (win ? path.win32.join(root, ver) : path.posix.join(root, ver, "bin")))
}

/**
 * Locate the `agy` executable on this machine.
 * Checks `AGY_PATH` / `options.agyPath`, then `PATH`, then standard user/homebrew locations.
 */
export function findAgy(options = {}) {
  const env = options.env || process.env
  const platform = options.platform || process.platform
  const win = platform === "win32"
  const p = win ? path.win32 : path.posix
  const explicit = options.agyPath || envGet(env, "AGY_PATH", win)
  if (explicit && typeof explicit === "string") {
    const trimmed = explicit.trim()
    if (trimmed && p.isAbsolute(trimmed) && isExecutable(trimmed, platform)) return trimmed
    return null
  }

  const rawPath = envGet(env, "PATH", win) || ""
  const sep = win ? ";" : ":"
  for (const entry of rawPath.split(sep)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1")
    if (!dir) continue
    const found = resolveCandidate(dir, win)
    if (found) return found
  }

  const home = options.homeDir || (win ? envGet(env, "USERPROFILE", true) : envGet(env, "HOME", false)) || os.homedir()
  const extraDirs = win
    ? [
        envGet(env, "LOCALAPPDATA", true) ? p.join(envGet(env, "LOCALAPPDATA", true), "Programs", "antigravity", "bin") : "",
        envGet(env, "APPDATA", true) ? p.join(envGet(env, "APPDATA", true), "npm") : "",
        p.join(home, ".antigravity", "bin"),
        p.join(home, ".local", "bin"),
      ]
    : [
        p.join(home, ".local", "bin"),
        p.join(home, ".antigravity", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        p.join(home, ".local", "share", "mise", "shims"),
        p.join(home, ".volta", "bin"),
        p.join(home, ".asdf", "shims"),
        p.join(home, ".npm-global", "bin"),
        ...nvmBinDirs(home, false),
      ]

  for (const dir of extraDirs) {
    const found = resolveCandidate(dir, win)
    if (found) return found
  }
  return null
}

/**
 * Run `agy --version` and return the parsed semver string (cached by path + mtimeMs).
 */
export async function getAgyVersion(agyPath, options = {}) {
  if (!agyPath) return null
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(agyPath).mtimeMs
  } catch {
    return null
  }
  const cacheKey = `${agyPath}:${mtimeMs}`
  if (!options.force && versionCache.has(cacheKey)) {
    return versionCache.get(cacheKey)
  }

  const res = await new Promise((resolve) => {
    let settled = false
    const done = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }
    let child
    try {
      child = spawnAgy(agyPath, ["--version"], {
        env: options.env || process.env,
        platform: options.platform,
        cwd: os.tmpdir(),
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch {
      done(null)
      return
    }
    let out = ""
    const collect = (chunk) => {
      if (out.length < MAX_CAPTURE_BYTES) out += chunk.toString("utf8")
    }
    child.stdout?.on("data", collect)
    child.stderr?.on("data", collect)
    child.on("error", () => done(null))
    child.on("close", (code) => {
      if (code !== 0) done(null)
      else done(parseVersion(out))
    })
    const timer = setTimeout(() => {
      killTree(child, "SIGKILL")
      done(null)
    }, options.timeoutMs || VERSION_TIMEOUT_MS)
    timer.unref?.()
  })

  if (res) versionCache.set(cacheKey, res)
  return res
}

export function settingsArg(options = false) {
  const opts = typeof options === "boolean" ? { useG1Credits: options } : options || {}
  const settings = { useG1Credits: Boolean(opts.useG1Credits) }
  if (Array.isArray(opts.trustedWorkspaces) && opts.trustedWorkspaces.length > 0) {
    settings.trustedWorkspaces = opts.trustedWorkspaces.filter((w) => typeof w === "string" && w)
  }
  if (Array.isArray(opts.allowMcpServers) && opts.allowMcpServers.length > 0) {
    const allow = opts.allowMcpServers
      .filter((s) => typeof s === "string" && /^[A-Za-z0-9._-]+$/.test(s))
      .map((s) => `mcp(${s}/*)`)
    if (allow.length > 0) settings.permissions = { allow }
  }
  return JSON.stringify(settings)
}

export function acpArgsFor({
  geminiDir,
  appDataDir = "antigravity-cli",
  logFile,
  useG1Credits = false,
  trustedWorkspaces,
  allowMcpServers,
} = {}) {
  const args = [
    "--settings",
    settingsArg({ useG1Credits, trustedWorkspaces, allowMcpServers }),
    "acp",
    "--disable-telemetry",
  ]
  if (geminiDir) {
    args.push("--gemini-dir", geminiDir, "--app-data-dir", appDataDir || "antigravity-cli")
  }
  if (logFile) {
    args.push("--log-file", logFile)
  }
  return args
}

function cmdArg(arg) {
  return SAFE_ARG.test(arg) ? arg : JSON.stringify(arg)
}

export function spawnAgy(agyPath, args, options = {}) {
  const platform = options.platform || process.platform
  const win = platform === "win32"
  const spawnOpts = {
    cwd: options.cwd || os.tmpdir(),
    env: options.env || process.env,
    stdio: options.stdio || ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: !win,
  }
  if (win && /\.(cmd|bat)$/i.test(agyPath)) {
    const comspec = envGet(spawnOpts.env, "ComSpec", true) || "cmd.exe"
    const command = [cmdArg(agyPath), ...args.map(cmdArg)].join(" ")
    return spawn(comspec, ["/d", "/s", "/c", `"${command}"`], {
      ...spawnOpts,
      windowsVerbatimArguments: true,
    })
  }
  return spawn(agyPath, args, spawnOpts)
}

export function killTree(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const pid = child.pid
  if (!pid) return
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    } catch {
      try { child.kill(signal) } catch {}
    }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try { child.kill(signal) } catch {}
  }
}

export function oldAgyError(version, agyPath = "agy", minVersion = MIN_AGY_VERSION) {
  const minText = minVersion.join(".")
  const verText = version ? ` (${version})` : ""
  return `agy${verText} at ${agyPath} is too old for magpie-antigravity-acp; ${minText} or newer is required. Run \`agy update\` or install from ${INSTALL_PAGE}.`
}
