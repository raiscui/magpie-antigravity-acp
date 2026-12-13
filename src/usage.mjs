import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { accountEnv, hasIsolatedStoreFile } from "./accounts.mjs"
import { VERIFY_ADVICE, validationUrlFromText } from "./errors.mjs"
import { foldModels, isOrchestrator, readCachedModels } from "./models.mjs"
import { killTree, SESSION_SETTINGS, spawnAgy, USAGE_SUBCOMMAND_MIN_VERSION, versionAtLeast } from "./resolve-agy.mjs"

const TIMEOUT_MS = 45_000
const CALL_WAIT_MS = 17_000
const LATE_FRESH_MS = 3 * 60 * 1000
const LATE_KEPT_MS = 5 * 60 * 60 * 1000
const MAX_OUTPUT_BYTES = 1024 * 1024

const pending = new Map()
const late = new Map()

const text = (v) => (typeof v === "string" ? v.trim() : "")
const field = (obj, camel, snake) => obj?.[camel] ?? obj?.[snake]

function normalizeName(v) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.,;]$/, "")
}

const stripEffortSuffix = (name) => name.replace(/\s+\((?:high|medium|low|minimal|xhigh|max)\)$/i, "")

function buildNameIndex(rawModels) {
  const rows = Array.isArray(rawModels) ? rawModels.filter((m) => m && typeof m.id === "string" && m.id && !isOrchestrator(m)) : []
  if (rows.length === 0) return new Map()
  const { routes } = foldModels(rows)
  const families = new Map()
  const shown = new Map()
  const claims = new Map()

  for (const m of rows) {
    const route = routes.get(m.id)
    const family = route?.canonicalId || m.id
    if (!families.has(family)) families.set(family, new Set())
    families.get(family).add(m.id)
    if (route?.byEffort) {
      for (const id of route.byEffort.values()) families.get(family).add(id)
    }
    const nm = normalizeName(m.name)
    if (!nm) continue
    if (!shown.has(family)) {
      shown.set(family, stripEffortSuffix(String(m.name).trim().replace(/\s+/g, " ")))
    }
    for (const alias of [nm, stripEffortSuffix(nm)]) {
      if (!claims.has(alias)) claims.set(alias, new Set())
      claims.get(alias).add(family)
    }
  }
  for (const [family, ids] of families) ids.add(family)

  const index = new Map()
  for (const [nm, owners] of claims) {
    if (owners.size !== 1) continue
    const [family] = owners
    index.set(nm, { family, ids: [...families.get(family)].sort(), name: shown.get(family) || family })
  }
  return index
}

function listedNames(description) {
  const listed = /Models within this group:\s*(.+)/i.exec(String(description ?? ""))
  if (!listed) return null
  return listed[1]
    .split(/,|\s+and\s+/i)
    .map(normalizeName)
    .filter(Boolean)
}

function familiesInGroup(group, nameIndex) {
  if (!nameIndex.size) return []
  const found = new Map()
  const add = (entry) => {
    if (entry && !found.has(entry.family)) found.set(entry.family, entry)
  }
  for (const nm of listedNames(group?.description) || []) add(nameIndex.get(nm))
  if (!found.size) {
    add(
      nameIndex.get(
        normalizeName(
          (group?.displayName || group?.display_name || group?.name || "").replace(/\s+models$/i, ""),
        ),
      ),
    )
  }
  return [...found.values()].map((e) => ({ id: e.family, name: e.name, ids: e.ids }))
}

function vendorOf(id, name) {
  const l = id.toLowerCase()
  if (l.startsWith("gemini")) return "Gemini"
  if (l.startsWith("claude")) return "Claude"
  if (l.startsWith("gpt-oss")) return "GPT-OSS"
  return String(name ?? "").trim().split(" ")[0] || id.split("-")[0]
}

function cadence(bucket, id, name) {
  const value = text(bucket.window) || `${id} ${name}`
  if (/^(?:5h|five[_ -]?hours?|five_hour|session)$/i.test(value) || (!text(bucket.window) && /(?:5h|five[ _-]hour|session)/i.test(value))) {
    return { name: "5 hours", span: 5 * 60 * 60 }
  }
  if (/^(?:weekly|week|7d|seven[_ -]?days?)$/i.test(value) || (!text(bucket.window) && /(?:weekly|week|7d)/i.test(value))) {
    return { name: "7 days", span: 7 * 24 * 60 * 60 }
  }
  return { name: name || id }
}

function resetTime(value) {
  if (value == null || value === "" || typeof value === "boolean") return undefined
  const raw = String(value)
  let ms
  if (/^\d+(?:\.\d+)?$/.test(raw)) ms = Number(raw) * (Number(raw) < 1e11 ? 1000 : 1)
  else if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) ms = Date.parse(raw)
  if (!Number.isFinite(ms) || ms <= 0 || ms > 253402300799999) return undefined
  return new Date(ms).toISOString()
}

export function parseUsageReport(value, rawModels = []) {
  let report
  try {
    report = typeof value === "string" ? JSON.parse(value) : value
  } catch {
    throw new Error("agy returned an invalid usage report.")
  }

  if (report?.status !== "SUCCESS" || report?.command?.name !== "usage") {
    const detail = text(report?.error) || text(report?.response)
    if (/verify your account|VALIDATION_REQUIRED/i.test(detail)) {
      const link = validationUrlFromText(detail)
      const err = new Error(
        link
          ? `Google wants this account verified before Antigravity serves it again — ${VERIFY_ADVICE}: open ${link} in a browser signed in to it, verify it, then try again.`
          : `Google wants this account verified before Antigravity serves it again — ${VERIFY_ADVICE}.`,
      )
      err.kind = "verify"
      throw err
    }
    if (/not (?:logged|signed) in|unauthenticated|authentication required|invalid_grant/i.test(detail)) {
      const err = new Error("agy usage needs authentication. Sign in again in Magpie.")
      err.kind = "auth"
      throw err
    }
    throw new Error(detail || "agy could not read usage.")
  }

  const nameIndex = buildNameIndex(rawModels)
  const groups = report.command.data?.groups
  const windows = []
  const models = new Map()

  for (const group of Array.isArray(groups) ? groups : []) {
    const pool = (text(field(group, "displayName", "display_name")) || text(group?.name) || "Quota")
      .replace(/\s+models$/i, "")
      .replace(/\s+and\s+/gi, " & ")
    const families = familiesInGroup(group, nameIndex)
    const ids = [...new Set(families.flatMap((f) => f.ids))].sort()
    let tightest
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const id = text(field(bucket, "bucketId", "bucket_id")) || text(bucket?.id)
      if (!id || bucket?.disabled === true) continue
      const label = text(field(bucket, "displayName", "display_name")) || text(bucket?.name)
      const period = cadence(bucket, id, label)
      const remaining = bucket.remaining
      const fraction =
        field(bucket, "remainingFraction", "remaining_fraction") ??
        field(remaining, "remainingFraction", "remaining_fraction") ??
        (remaining?.case === "remainingFraction" ? remaining.value : undefined)
      const known = typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1
      const resetsAt = resetTime(field(bucket, "resetTime", "reset_time"))
      const w = {
        name: period.name,
        pool,
        aside: true,
        ...(ids.length ? { models: ids } : {}),
        ...(known ? { used: Math.round((1 - fraction) * 1e8) / 1e6 } : { display: "Limits not available" }),
        ...(period.span ? { span: period.span } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      }
      windows.push(w)
      if (known && (!tightest || w.used > tightest.used)) tightest = w
    }
    if (!tightest) continue
    for (const f of families) {
      const had = models.get(f.id)
      if (had && had.used >= tightest.used) continue
      models.set(f.id, {
        name: f.name,
        model: f.id,
        family: vendorOf(f.id, f.name),
        pool,
        models: f.ids,
        used: tightest.used,
        ...(tightest.span ? { span: tightest.span } : {}),
        ...(tightest.resetsAt ? { resetsAt: tightest.resetsAt } : {}),
      })
    }
  }

  if (!windows.some((w) => w.used !== undefined)) {
    throw new Error("Limits not available: agy returned no enabled, measured quota buckets.")
  }

  return {
    windows: [...[...models.values()].sort((a, b) => a.name.localeCompare(b.name)), ...windows],
  }
}

function runUsageCommand(agyPath, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }
    let child
    try {
      child = spawnAgy(agyPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
      try { child.stdin.end() } catch {}
    } catch (err) {
      finish({ code: 1, stdout: "", stderr: err.message, timedOut: false })
      return
    }
    const outChunks = []
    let outLen = 0
    let stderr = ""
    const stop = () => killTree(child, "SIGKILL")
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on("data", (c) => {
      outLen += c.length
      if (outLen <= MAX_OUTPUT_BYTES) outChunks.push(c)
      else stop()
    })
    child.stderr?.on("data", (c) => {
      if (stderr.length < 4096) stderr += c.toString("utf8")
      if (/Authentication required/i.test(stderr)) stop()
    })
    child.on("error", (err) => finish({ code: 1, stdout: "", stderr: err.message, timedOut }))
    child.on("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr,
        timedOut,
      })
    })
  })
}

async function fetchUsage(agyPath, accountDir, { agyVersion, env = process.env, timeoutMs = TIMEOUT_MS, usageCmdOnly = false }) {
  if (!hasIsolatedStoreFile(accountDir)) {
    return {
      windows: [],
      error: "agy-acp: this account is signed out; sign in again",
      signIn: "expired",
    }
  }
  const hasUsageSub = agyVersion && versionAtLeast(agyVersion, USAGE_SUBCOMMAND_MIN_VERSION)
  if (!hasUsageSub && usageCmdOnly) {
    return { notRead: true, windows: [], signIn: "kept" }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-acp-usage-"))
  try {
    for (const name of process.platform === "win32" ? ["open.cmd"] : ["open", "xdg-open"]) {
      fs.writeFileSync(
        path.join(tmpDir, name),
        process.platform === "win32" ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n",
        { mode: 0o700 },
      )
    }
    const baseEnv = accountEnv(accountDir, env)
    const childEnv = {
      ...baseEnv,
      ...(process.platform === "win32" ? { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : {}),
      PATH: tmpDir + path.delimiter + (baseEnv.PATH ?? baseEnv.Path ?? ""),
      BROWSER: path.join(tmpDir, process.platform === "win32" ? "open.cmd" : "open"),
    }
    const args = hasUsageSub
      ? ["usage", "--output-format", "json"]
      : ["--settings", SESSION_SETTINGS, "--output-format", "json", "--print", "/usage"]

    const result = await runUsageCommand(agyPath, args, { cwd: tmpDir, env: childEnv, timeoutMs })
    if (result.timedOut) {
      return {
        windows: [],
        error: `agy's usage check did not finish within ${Math.round(timeoutMs / 1000)}s.`,
        signIn: "kept",
      }
    }

    const cached = readCachedModels(accountDir)
    const modelsList = cached?.models ?? []
    let report
    try {
      report = JSON.parse(result.stdout)
    } catch {
      const combined = `${result.stdout}\n${result.stderr}`
      if (/verify your account|VALIDATION_REQUIRED/i.test(combined)) {
        const link = validationUrlFromText(combined)
        return {
          windows: [],
          error: link
            ? `Google wants this account verified — ${VERIFY_ADVICE}: open ${link}`
            : `Google wants this account verified — ${VERIFY_ADVICE}.`,
          signIn: "kept",
        }
      }
      if (/authentication required|not (?:logged|signed) in|unauthenticated/i.test(combined)) {
        return {
          windows: [],
          error: "agy-acp: this account needs sign-in; sign in again",
          signIn: "expired",
        }
      }
      return {
        windows: [],
        error: `agy usage failed (exit ${result.code})${result.stderr ? `: ${result.stderr.trim().slice(0, 200)}` : ""}`,
        signIn: "kept",
      }
    }

    try {
      const parsed = parseUsageReport(report, modelsList)
      return {
        ...parsed,
        ...(cached?.tier?.name ? { plan: cached.tier.name } : {}),
        signIn: "kept",
      }
    } catch (err) {
      return {
        windows: [],
        error: err.message,
        signIn: err.kind === "auth" ? "expired" : "kept",
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  }
}

function keptUntil(reply, at) {
  let until = at + LATE_KEPT_MS
  for (const w of reply?.windows ?? []) {
    const reset = Date.parse(w?.resetsAt ?? "")
    if (Number.isFinite(reset)) until = Math.min(until, reset)
  }
  return until
}

export async function readUsage(
  agyPath,
  accountDir,
  { agyVersion, env = process.env, signal, usageCmdOnly = false, timeoutMs = TIMEOUT_MS, waitMs = CALL_WAIT_MS, now = Date.now } = {},
) {
  const asked = now()
  const keptNow = () => {
    const k = late.get(accountDir)
    if (k && now() >= k.until) late.delete(accountDir)
    return late.get(accountDir) ?? null
  }
  const kept = keptNow()
  if (kept && now() - kept.at < LATE_FRESH_MS) {
    late.delete(accountDir)
    return { ...structuredClone(kept.reply), signIn: "kept" }
  }

  let entry = pending.get(accountDir)
  if (!entry) {
    entry = { waiting: 0 }
    entry.done = fetchUsage(agyPath, accountDir, { agyVersion, env, timeoutMs, usageCmdOnly })
      .catch((err) => ({
        windows: [],
        error: `agy's usage couldn't be read: ${err?.message ?? err}`,
        signIn: "kept",
      }))
      .then((reply) => {
        pending.delete(accountDir)
        if (reply.error) late.delete(accountDir)
        else if (entry.waiting === 0) {
          const at = now()
          late.set(accountDir, { reply, at, until: keptUntil(reply, at) })
        }
        return reply
      })
    pending.set(accountDir, entry)
  }

  entry.waiting++
  let timer
  let onAbort
  const gaveUp = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, waitMs - (now() - asked)))
    timer.unref?.()
    onAbort = () => resolve(null)
    if (signal?.aborted) resolve(null)
    else signal?.addEventListener("abort", onAbort, { once: true })
  })

  const reply = await Promise.race([entry.done, gaveUp])
  clearTimeout(timer)
  signal?.removeEventListener("abort", onAbort)
  entry.waiting--

  if (reply) return structuredClone(reply)
  const before = keptNow()
  if (before) return { ...structuredClone(before.reply), signIn: "kept" }
  return {
    windows: [],
    error: "agy is still reading this account's quota; it will appear on the next refresh.",
    signIn: "kept",
  }
}
