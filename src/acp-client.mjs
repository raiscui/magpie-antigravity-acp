import fs from "node:fs"
import os from "node:os"
import { acpArgsFor, killTree, spawnAgy } from "./resolve-agy.mjs"

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
const STOP_GRACE_MS = 2_000
const MAX_STDERR_BYTES = 16 * 1024
const MAX_LOG_DELTA_BYTES = 256 * 1024

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Opts ACP `session/new`, `session/resume`, and `session/load` into eager MCP server loading
 * for `agy >= 1.5.26`, preventing MCP servers from falling back to lazy `call_mcp_tool`.
 */
export function withEagerMcpServers(params, serverNames) {
  if (!isObject(params) || !Array.isArray(serverNames)) return params
  const unique = [...new Set(serverNames.filter((n) => typeof n === "string" && n))]
  if (unique.length === 0) return params
  const meta = isObject(params._meta) ? params._meta : {}
  const antigravity = isObject(meta.antigravity) ? meta.antigravity : {}
  return {
    ...params,
    _meta: {
      ...meta,
      antigravity: {
        ...antigravity,
        eagerMcpServers: unique,
      },
    },
  }
}

export function isAllowedMcpPermission(params, allowMcpServers) {
  if (!isObject(params) || !Array.isArray(allowMcpServers) || allowMcpServers.length === 0) return false
  const tc = isObject(params.toolCall) ? params.toolCall : {}
  const name = typeof tc.name === "string" ? tc.name : typeof params.tool === "string" ? params.tool : ""
  const title = typeof tc.title === "string" ? tc.title : ""
  const rawServer = isObject(tc.rawInput) && typeof tc.rawInput.ServerName === "string" ? tc.rawInput.ServerName : ""

  for (const server of allowMcpServers) {
    if (typeof server !== "string" || !server) continue
    if (name.startsWith(`mcp_${server}_`) || name.startsWith(`${server}/`) || name.startsWith(`mcp(${server}/`)) {
      return true
    }
    if (title.includes(`mcp(${server}/`) || title.includes(`mcp_${server}_`) || title.includes(`"${server}/`) || title.startsWith(`${server}/`)) {
      return true
    }
    if (name === "call_mcp_tool" && rawServer === server) {
      return true
    }
  }
  return false
}

export function allowOptionId(params) {
  const options = Array.isArray(params?.options) ? params.options : []
  const byKind = (kind) => options.find((o) => isObject(o) && o.kind === kind && typeof o.optionId === "string")
  const match =
    byKind("allow_once") ||
    byKind("allow_always") ||
    options.find((o) => isObject(o) && typeof o.optionId === "string" && /allow/i.test(o.optionId))
  return match?.optionId ?? null
}

/**
 * Starts `agy acp`, runs JSON-RPC `initialize`, and manages request/notification lifecycle.
 */
export async function openAgyAcp({
  agyPath,
  geminiDir,
  appDataDir = "antigravity-cli",
  env = process.env,
  cwd = os.tmpdir(),
  logFile,
  useG1Credits = false,
  trustedWorkspaces,
  allowMcpServers = [],
  clientName = "magpie-antigravity-acp",
  clientVersion = "0.1.0",
  initTimeoutMs = 45_000,
  onNotification,
  onServerRequest,
  onExit,
  onSpawn,
} = {}) {
  const args = acpArgsFor({ geminiDir, appDataDir, logFile, useG1Credits, trustedWorkspaces, allowMcpServers })
  const child = spawnAgy(agyPath, args, {
    env,
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  })
  onSpawn?.(child)

  let buffer = ""
  let stderrTail = ""
  let nextId = 1
  let childExited = false
  let disconnectError = null
  let logOffset = 0
  const pending = new Map()

  const failAll = (err) => {
    disconnectError ??= err
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(err)
    }
    pending.clear()
  }

  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk) => {
    if (stderrTail.length < MAX_STDERR_BYTES) {
      stderrTail += chunk.slice(0, MAX_STDERR_BYTES - stderrTail.length)
    }
  })

  child.stdout?.setEncoding("utf8")
  child.stdout?.on("data", (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg && msg.id !== undefined && msg.method === undefined) {
        const entry = pending.get(msg.id)
        if (!entry) continue
        pending.delete(msg.id)
        clearTimeout(entry.timer)
        entry.cleanupAbort?.()
        if (msg.error) {
          const err = new Error(msg.error.message || "agy ACP error")
          err.code = msg.error.code
          err.data = msg.error.data
          entry.reject(err)
        } else {
          entry.resolve(msg.result ?? {})
        }
      } else if (msg && msg.id !== undefined && typeof msg.method === "string") {
        Promise.resolve()
          .then(() => onServerRequest?.(msg))
          .then((result) => {
            if (childExited || child.stdin.destroyed) return
            if (result !== undefined) {
              child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n")
              return
            }
            if (msg.method === "session/request_permission") {
              const optionId = isAllowedMcpPermission(msg.params, allowMcpServers) ? allowOptionId(msg.params) : null
              const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" }
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { outcome },
                }) + "\n",
              )
              return
            }
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: "Not supported" },
              }) + "\n",
            )
          })
          .catch((err) => {
            if (childExited || child.stdin.destroyed) return
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32603, message: String(err?.message || err) },
              }) + "\n",
            )
          })
      } else if (msg && typeof msg.method === "string") {
        try {
          onNotification?.(msg)
        } catch {}
      }
    }
  })

  child.stdin?.on("error", (err) => failAll(err))
  child.on("error", (err) => {
    childExited = true
    failAll(err)
    onExit?.({ code: null, signal: null, error: err })
  })
  child.on("exit", (code, signal) => {
    childExited = true
    const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : ""
    failAll(
      Object.assign(new Error(`agy exited (${code ?? signal ?? "unknown"})${detail}`), {
        exitCode: code,
        signal,
      }),
    )
    onExit?.({ code, signal })
  })

  function notify(method, params) {
    if (childExited || disconnectError || child.stdin.destroyed) return false
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n")
    return true
  }

  function call(method, params, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (disconnectError) {
        reject(disconnectError)
        return
      }
      if (signal?.aborted) {
        const err = new Error("Aborted")
        err.name = "AbortError"
        reject(err)
        return
      }
      const id = nextId++
      let cleanupAbort
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              pending.delete(id)
              cleanupAbort?.()
              reject(Object.assign(new Error(`agy ACP timeout on ${method}`), { code: "TIMEOUT" }))
            }, timeoutMs)
          : null
      timer?.unref?.()

      if (signal) {
        const onAbort = () => {
          pending.delete(id)
          if (timer) clearTimeout(timer)
          if (isObject(params) && typeof params.sessionId === "string") {
            notify("session/cancel", { sessionId: params.sessionId })
          }
          const err = new Error("Aborted")
          err.name = "AbortError"
          reject(err)
        }
        signal.addEventListener("abort", onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener("abort", onAbort)
      }

      pending.set(id, { resolve, reject, timer, cleanupAbort })
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n",
      )
    })
  }

  function readLogDelta() {
    if (!logFile) return ""
    let fd
    try {
      fd = fs.openSync(logFile, "r")
      const size = fs.fstatSync(fd).size
      if (size <= logOffset) return ""
      const readLen = Math.min(size - logOffset, MAX_LOG_DELTA_BYTES)
      const start = size - readLen
      const buf = Buffer.alloc(readLen)
      const n = fs.readSync(fd, buf, 0, readLen, start)
      logOffset = size
      return buf.toString("utf8", 0, n)
    } catch {
      return ""
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
    }
  }

  function close() {
    try {
      child.stdin?.end()
    } catch {}
    if (childExited) return
    const timer = setTimeout(() => {
      if (!childExited) killTree(child, "SIGKILL")
    }, STOP_GRACE_MS)
    timer.unref?.()
    child.once("exit", () => clearTimeout(timer))
  }

  try {
    const init = await call(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: clientName, version: clientVersion },
      },
      { timeoutMs: initTimeoutMs },
    )
    return {
      child,
      init,
      agentVersion: init?.agentInfo?.version ?? null,
      call,
      notify,
      readLogDelta,
      stderr: () => stderrTail,
      alive: () => !childExited && !disconnectError,
      close,
    }
  } catch (err) {
    close()
    throw err
  }
}
