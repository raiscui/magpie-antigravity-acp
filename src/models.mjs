import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { openAgyAcp } from "./acp-client.mjs"
import {
  accountEnv,
  appDataDirOf,
  ensureAccountSubdirs,
  geminiDirOf,
  modelSessionFileOf,
  modelsCacheFileOf,
  prepareIsolatedLaunchDir,
} from "./accounts.mjs"
import { isSignInRequiredError } from "./errors.mjs"

export const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"]
const LEVEL_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max)$/i
const LEVEL_NAME_RE = /\s*\((minimal|low|medium|high|xhigh|max)\)\s*$/i
const ORCHESTRATOR_RE = /(?:^|-)orchestrator(?:$|-)/i
const ORCHESTRATOR_NAME_RE = /^Orchestrator\b/i
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const MAX_MODELS = 200
const MAX_TEXT = 200
const MAX_ID = 256

export function isOrchestrator(model) {
  const id = typeof model === "string" ? model : model?.id ?? ""
  const name = typeof model === "string" ? "" : model?.name ?? ""
  return ORCHESTRATOR_RE.test(id) || ORCHESTRATOR_NAME_RE.test(name)
}

export function orderModels(models) {
  if (!Array.isArray(models) || models.length < 2) return Array.isArray(models) ? [...models] : []
  const direct = []
  const orchestrators = []
  for (const model of models) {
    ;(isOrchestrator(model) ? orchestrators : direct).push(model)
  }
  return direct.concat(orchestrators)
}

function shortText(value, max) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined
}

export function findModelOption(configOptions) {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      entry.type === "select" &&
      (entry.category === "model" || entry.id === "model"),
  )
}

export function findThoughtOption(configOptions) {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      entry.type === "select" &&
      (entry.category === "thought_level" ||
        entry.id === "thought_level" ||
        entry.id === "reasoning_effort"),
  )
}

export function effortsFromConfigOptions(configOptions) {
  const option = findThoughtOption(configOptions)
  if (!option || !Array.isArray(option.options)) return {}
  const values = option.options
    .filter((item) => item && typeof item === "object" && typeof item.value === "string")
    .map((item) => item.value.toLowerCase())
  const efforts = EFFORT_ORDER.filter((level) => values.includes(level))
  if (efforts.length === 0) return {}
  const current = typeof option.currentValue === "string" ? option.currentValue.toLowerCase() : ""
  return {
    efforts,
    ...(efforts.includes(current) ? { defaultEffort: current } : {}),
  }
}

export function modelsFromConfigOptions(configOptions) {
  const option = findModelOption(configOptions)
  if (!option || !Array.isArray(option.options)) return []
  const models = []
  const seen = new Set()
  const add = (raw, group) => {
    if (!raw || typeof raw !== "object" || models.length >= MAX_MODELS) return
    const id = shortText(raw.value, MAX_ID)
    const name = shortText(raw.name, MAX_TEXT)
    if (!id || !name || seen.has(id)) return
    seen.add(id)
    const description = shortText(raw.description, MAX_TEXT)
    const groupName = shortText(group, MAX_TEXT)
    models.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(groupName ? { group: groupName } : {}),
    })
  }
  for (const item of option.options) {
    if (item && typeof item === "object" && Array.isArray(item.options)) {
      for (const grouped of item.options) add(grouped, item.name)
    } else {
      add(item)
    }
  }
  return orderModels(models)
}

export function readModelSession(accountDir) {
  if (!accountDir) return null
  const file = modelSessionFileOf(accountDir)
  try {
    if (fs.statSync(file).size > 1024) return null
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    return data && typeof data.sessionId === "string" && SESSION_ID_RE.test(data.sessionId)
      ? data.sessionId
      : null
  } catch {
    return null
  }
}

export function writeModelSession(accountDir, sessionId) {
  if (!accountDir || typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return
  const file = modelSessionFileOf(accountDir)
  try {
    ensureAccountSubdirs(accountDir)
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ sessionId }) + "\n", { mode: 0o600 })
    try {
      fs.renameSync(tmp, file)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  } catch {}
}

export function readCachedModels(accountDir) {
  if (!accountDir) return null
  const file = modelsCacheFileOf(accountDir)
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    if (Array.isArray(data?.models) && data.models.length > 0) return data
  } catch {}
  return null
}

export function writeCachedModels(accountDir, payload) {
  if (!accountDir || !Array.isArray(payload?.models)) return
  const file = modelsCacheFileOf(accountDir)
  try {
    ensureAccountSubdirs(accountDir)
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 })
    try {
      fs.renameSync(tmp, file)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  } catch {}
}

/**
 * Discovers Antigravity models and per-model `thought_level` options over ACP.
 * Returns `{ models, tier, sessionId }` or throws on sign-in/connection error.
 */
export async function listModelsOverAcp(agyPath, accountDir, { forceRefresh = false, env = process.env } = {}) {
  if (!forceRefresh) {
    const cached = readCachedModels(accountDir)
    if (cached) return cached
  }

  ensureAccountSubdirs(accountDir)
  const probeCwd = path.join(accountDir, "probe-workspace")
  fs.mkdirSync(probeCwd, { recursive: true, mode: 0o700 })
  const launch = await prepareIsolatedLaunchDir(accountDir)

  const acp = await openAgyAcp({
    agyPath,
    geminiDir: launch.geminiDir,
    appDataDir: launch.appDataDir,
    env: accountEnv(accountDir, env),
    cwd: probeCwd,
  })

  try {
    const sessionCaps = acp.init?.agentCapabilities?.sessionCapabilities || {}
    const previous = readModelSession(accountDir)
    let result = null
    let sessionId = null
    if (previous && sessionCaps.resume) {
      try {
        result = await acp.call("session/resume", { sessionId: previous, cwd: probeCwd, mcpServers: [] })
        sessionId = previous
      } catch {
        result = null
      }
    }
    if (!result) {
      result = await acp.call("session/new", { cwd: probeCwd, mcpServers: [] })
      sessionId = typeof result.sessionId === "string" ? result.sessionId : null
    }

    const models = modelsFromConfigOptions(result.configOptions)
    const modelOption = findModelOption(result.configOptions)
    const current = modelOption && typeof modelOption.currentValue === "string" ? modelOption.currentValue : null

    for (const model of models) {
      let opts = model.id === current ? result.configOptions : null
      if (!opts && sessionId && modelOption) {
        const switched = await acp
          .call("session/set_config_option", { sessionId, configId: modelOption.id, value: model.id })
          .catch(() => null)
        opts = switched && Array.isArray(switched.configOptions) ? switched.configOptions : null
      }
      Object.assign(model, effortsFromConfigOptions(opts))
    }

    if (sessionId && sessionCaps.close) {
      await acp.call("session/close", { sessionId }).catch(() => {})
    }
    if (sessionId) writeModelSession(accountDir, sessionId)

    const tierName = shortText(result?._meta?.antigravity?.tier?.name, MAX_TEXT)
    const payload = {
      updatedAt: Date.now(),
      models,
      ...(tierName ? { tier: { name: tierName } } : {}),
    }
    if (models.length > 0) writeCachedModels(accountDir, payload)
    return payload
  } catch (err) {
    if (isSignInRequiredError(err)) {
      err.signInRequired = true
    }
    throw err
  } finally {
    acp.close()
    launch.cleanup()
  }
}

/**
 * Folds raw ACP models into Magpie model descriptors:
 * - If a model carries native `efforts` (from `thought_level`), expose `variants` directly
 *   and keep `acpModelId` as-is (passing `thought_level` via `session/set_config_option`).
 * - If models carry effort suffixes (`-low`, `-medium`, `-high`, ...), fold them into one
 *   canonical model with `variants` and `former` IDs, mapping each effort to its suffixed ID.
 */
export function foldModels(rawModels) {
  const rows = Array.isArray(rawModels) ? rawModels.filter((m) => m && typeof m.id === "string" && m.id) : []
  const ids = new Set(rows.map((m) => m.id))
  const suffixFamilies = new Map()

  for (const m of rows) {
    const match = LEVEL_SUFFIX_RE.exec(m.id)
    if (!match || isOrchestrator(m) || (Array.isArray(m.efforts) && m.efforts.length > 0)) continue
    const baseId = m.id.slice(0, match.index)
    if (!suffixFamilies.has(baseId)) suffixFamilies.set(baseId, [])
    suffixFamilies.get(baseId).push({ ...m, effort: match[1].toLowerCase() })
  }

  const saysOther = (l) => {
    const n = LEVEL_NAME_RE.exec(l.name ?? "")
    return n && n[1].toLowerCase() !== l.effort
  }
  for (const [baseId, levels] of suffixFamilies) {
    if (
      levels.length < 2 ||
      new Set(levels.map((l) => l.effort)).size !== levels.length ||
      ids.has(baseId) ||
      levels.some(saysOther)
    ) {
      suffixFamilies.delete(baseId)
    }
  }

  const familyOf = new Map()
  for (const [baseId, levels] of suffixFamilies) {
    for (const l of levels) familyOf.set(l.id, baseId)
  }

  const models = []
  const routes = new Map()

  for (const m of rows) {
    const baseId = familyOf.get(m.id)
    if (!baseId) {
      const efforts = Array.isArray(m.efforts)
        ? EFFORT_ORDER.filter((e) => m.efforts.includes(e))
        : []
      const defaultEffort =
        efforts.length > 0
          ? efforts.includes(m.defaultEffort)
            ? m.defaultEffort
            : efforts.includes("high")
              ? "high"
              : efforts.at(-1)
          : undefined
      models.push({
        id: m.id,
        name: m.name || m.id,
        ...(m.description ? { description: m.description } : {}),
        ...(m.group ? { group: m.group } : {}),
        ...(efforts.length > 0 ? { variants: efforts, defaultEffort } : {}),
      })
      if (efforts.length > 0) {
        routes.set(m.id, {
          canonicalId: m.id,
          efforts,
          defaultEffort,
          useThoughtLevel: true,
          byEffort: new Map(efforts.map((e) => [e, m.id])),
        })
      } else {
        routes.set(m.id, {
          canonicalId: m.id,
          efforts: [],
          defaultEffort: undefined,
          useThoughtLevel: false,
          byEffort: new Map(),
        })
      }
      continue
    }

    if (routes.has(baseId)) continue
    const levels = [...suffixFamilies.get(baseId)].sort(
      (a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort),
    )
    const efforts = levels.map((l) => l.effort)
    const defaultEffort = efforts.includes("high") ? "high" : efforts.at(-1)
    const named = levels.find((l) => l.effort === defaultEffort)
    const cleanedName = String(named?.name ?? "").replace(LEVEL_NAME_RE, "").trim()
    models.push({
      id: baseId,
      name: cleanedName && cleanedName !== named?.id ? cleanedName : baseId,
      variants: efforts,
      defaultEffort,
      former: levels.map((l) => l.id),
      ...(named?.group ? { group: named.group } : {}),
    })
    const route = {
      canonicalId: baseId,
      efforts,
      defaultEffort,
      useThoughtLevel: false,
      byEffort: new Map(levels.map((l) => [l.effort, l.id])),
    }
    routes.set(baseId, route)
    for (const l of levels) {
      routes.set(l.id, { ...route, fixedEffort: l.effort, fixedAcpModelId: l.id })
    }
  }

  return { models, routes }
}

export function contextWindowOf(modelId) {
  const id = String(modelId || "").toLowerCase()
  if (id.startsWith("gemini-")) return 1_048_576
  if (id.startsWith("claude-") && /(?:5\.5|4\.7|4\.6|sonnet-5|opus-5)/.test(id)) return 1_000_000
  if (id.startsWith("claude-")) return 250_000
  if (id.startsWith("gpt-oss")) return 131_072
  return 250_000
}

export function toMagpieModelEntry(m, providerNpm = "@ai-sdk/openai-compatible") {
  const hasVariants = Array.isArray(m.variants) && m.variants.length > 0
  const isGemini = /^gemini-/i.test(m.id)
  const isClaude = /^claude-/i.test(m.id)
  const multimodal = isGemini || isClaude
  const capabilities = {
    ...(hasVariants ? { reasoning: true } : {}),
    toolcall: true,
    ...(multimodal
      ? {
          attachment: true,
          input: { text: true, image: true, video: false, audio: isGemini, pdf: false },
          output: { text: true },
        }
      : {
          input: { text: true, image: false, video: false, audio: false, pdf: false },
          output: { text: true },
        }),
  }

  return {
    id: m.id,
    name: m.name,
    npm: providerNpm,
    api: { id: m.id, url: "agy-acp://local", npm: providerNpm },
    limit: { context: contextWindowOf(m.id), output: 65_536 },
    ...(hasVariants
      ? {
          reasoning: true,
          variants: Object.fromEntries(m.variants.map((e) => [e, { reasoningEffort: e }])),
          ...(Array.isArray(m.former) && m.former.length > 0 ? { former: m.former } : {}),
        }
      : {}),
    capabilities,
  }
}

export function effortOf(body, effortHeader = "") {
  const candidates = [effortHeader, body?.reasoning_effort, body?.reasoningEffort, body?.reasoning?.effort]
  for (const raw of candidates) {
    const val = String(raw ?? "").trim().toLowerCase()
    if (!val) continue
    if (val === "none" || val === "off") return "minimal"
    if (val === "ultra") return "max"
    if (EFFORT_ORDER.includes(val)) return val
  }
  if (body?.thinking?.type === "disabled") return "minimal"
  return ""
}

export function closestEffort(asked, available) {
  if (!Array.isArray(available) || available.length === 0) return ""
  const target = EFFORT_ORDER.indexOf(asked)
  if (target === -1) return available[0]
  let best = available[0]
  for (const cand of available.slice(1)) {
    const d = Math.abs(EFFORT_ORDER.indexOf(cand) - target)
    const bd = Math.abs(EFFORT_ORDER.indexOf(best) - target)
    if (d < bd || (d === bd && EFFORT_ORDER.indexOf(cand) > EFFORT_ORDER.indexOf(best))) {
      best = cand
    }
  }
  return best
}

export function resolveModelAndEffort(requestedModel, rawModels, body, effortHeader = "") {
  if (!requestedModel) return { acpModelId: "", thoughtLevel: "", canonicalModelId: "" }
  const { routes } = foldModels(rawModels)
  const route = routes.get(requestedModel)
  if (!route) {
    const asked = effortOf(body, effortHeader)
    return { acpModelId: requestedModel, thoughtLevel: asked, canonicalModelId: requestedModel }
  }
  if (route.fixedAcpModelId) {
    return {
      acpModelId: route.fixedAcpModelId,
      thoughtLevel: route.fixedEffort,
      canonicalModelId: route.canonicalId,
    }
  }
  const asked = effortOf(body, effortHeader)
  if (route.efforts.length === 0) {
    return { acpModelId: route.canonicalId, thoughtLevel: asked, canonicalModelId: route.canonicalId }
  }
  const chosen = asked ? closestEffort(asked, route.efforts) : route.defaultEffort
  const acpModelId = route.byEffort.get(chosen) || route.canonicalId
  return {
    acpModelId,
    thoughtLevel: chosen,
    canonicalModelId: route.canonicalId,
  }
}
