import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { openAgyAcp, withEagerMcpServers } from "./acp-client.mjs"
import { accountEnv, ensureAccountSubdirs, ensureIsolatedGeminiDir, ensureWorkspaceHooks } from "./accounts.mjs"
import { BridgeError, classifyError, shapeRefused, VERIFICATION_REQUIRED_TEXT_RE, WARNING_CHUNK_RE } from "./errors.mjs"
import { createMcpToolServer, MCP_SERVER_NAME, normalizeOpenAiTools } from "./mcp-bridge.mjs"
import { findModelOption, findThoughtOption, readCachedModels, resolveModelAndEffort } from "./models.mjs"
import { findAgy, getAgyVersion, LAZY_MCP_MIN_VERSION, MIN_AGY_VERSION, oldAgyError, versionAtLeast } from "./resolve-agy.mjs"
import {
  buildSeedSteps,
  canSeed,
  deleteSeededConversation,
  INPUT_BUDGET_BYTES,
  splitUtf8Chunks,
  utf8Bytes,
  writeSeededConversation,
} from "./seed.mjs"

const DEFAULT_TURN_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_PARK_TIMEOUT_MS = 165_000
const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000
const DEFAULT_STREAM_START_KEEPALIVE_MS = 25_000
const DEFAULT_MAX_PARKED = 32
const MAX_SESSIONS_PER_ACCOUNT = 32
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const TOOL_BATCH_WINDOW_MS = 40
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_AUDIO_BYTES = 20 * 1024 * 1024

const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/tiff",
  "image/svg+xml",
])

const DATA_URL_RE = /^data:([^;,]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i
const ATTACHMENT_MARKER_RE = /^\[attachment\s+([a-z0-9.+-]+\/[a-z0-9.+;=_-]+)\]$/i

function positiveIntEnv(name, fallback) {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function sha256(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex")
}

function readHeadersMap(input, init) {
  const merged = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  return {
    effort: merged.get("x-magpie-effort") || "",
    session: merged.get("x-magpie-session") || "",
    raw: merged,
  }
}

async function parseRequest(input, init) {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? ""
  let pathname = ""
  try {
    pathname = new URL(urlStr, "http://localhost").pathname
  } catch {
    pathname = urlStr
  }
  if (!pathname.endsWith("/chat/completions")) {
    throw new BridgeError(`Unsupported endpoint: ${pathname}`, { status: 404, kind: "not_found" })
  }

  let bodyText = init?.body
  if (bodyText === undefined && input instanceof Request) {
    bodyText = await input.text()
  }
  if (typeof bodyText !== "string") {
    if (bodyText instanceof Uint8Array || Buffer.isBuffer(bodyText)) {
      bodyText = Buffer.from(bodyText).toString("utf8")
    } else if (bodyText && typeof bodyText === "object") {
      bodyText = JSON.stringify(bodyText)
    }
  }
  let body
  try {
    body = JSON.parse(bodyText || "{}")
  } catch {
    throw new BridgeError("Invalid JSON request body", { status: 400, kind: "invalid_request" })
  }
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
    throw new BridgeError("messages must be a non-empty array", { status: 400, kind: "invalid_request" })
  }

  const headers = readHeadersMap(input, init)
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  return { body, headers, signal }
}

function parseDataUrl(url) {
  const match = DATA_URL_RE.exec(String(url || "").trim())
  if (!match) return null
  let mime = match[1].toLowerCase()
  if (mime === "image/jpg") mime = "image/jpeg"
  const b64 = match[2].replace(/\s+/g, "")
  const approxBytes = Math.floor((b64.length * 3) / 4)
  return { mime, data: b64, bytes: approxBytes }
}

function extractMessageParts(msg, isLastUserMessage) {
  const textParts = []
  const mediaBlocks = []
  const content = msg?.content

  if (typeof content === "string") {
    if (isLastUserMessage) {
      for (const line of content.split(/\r?\n/)) {
        const m = ATTACHMENT_MARKER_RE.exec(line.trim())
        if (m) throw shapeRefused(`agy-acp cannot accept text attachment placeholder [${m[1]}]`)
      }
    }
    textParts.push(content)
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "text" || part.type === "input_text") {
        const txt = String(part.text ?? "")
        if (isLastUserMessage && ATTACHMENT_MARKER_RE.test(txt.trim())) {
          throw shapeRefused(`agy-acp cannot accept attachment placeholder: ${txt.trim()}`)
        }
        textParts.push(txt)
      } else if (part.type === "image_url") {
        const rawUrl = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        const parsed = parseDataUrl(rawUrl)
        if (!parsed) {
          throw shapeRefused("agy-acp only supports inline base64 data: URLs for images, not remote links")
        }
        if (!SUPPORTED_IMAGE_MIMES.has(parsed.mime)) {
          throw shapeRefused(`agy-acp does not support image type ${parsed.mime}`)
        }
        if (parsed.bytes > MAX_IMAGE_BYTES) {
          throw shapeRefused("Image attachment exceeds 10 MB limit")
        }
        mediaBlocks.push({ type: "image", mimeType: parsed.mime, data: parsed.data })
      } else if (part.type === "input_audio") {
        const b64 = part.input_audio?.data
        const fmt = String(part.input_audio?.format || "wav").toLowerCase()
        if (typeof b64 !== "string" || !b64) {
          throw shapeRefused("Invalid input_audio payload")
        }
        const mime = fmt === "mp3" ? "audio/mpeg" : `audio/${fmt}`
        if (Math.floor((b64.length * 3) / 4) > MAX_AUDIO_BYTES) {
          throw shapeRefused("Audio attachment exceeds 20 MB limit")
        }
        mediaBlocks.push({ type: "audio", mimeType: mime, data: b64 })
      } else {
        throw shapeRefused(`agy-acp does not support message part type ${part.type}`)
      }
    }
  }

  return { text: textParts.join("\n"), mediaBlocks }
}

function extractSystemText(messages) {
  const sysParts = []
  for (const m of messages) {
    if (m?.role === "system" || m?.role === "developer") {
      const { text } = extractMessageParts(m, false)
      if (text.trim()) sysParts.push(text.trim())
    }
  }
  return sysParts.join("\n\n")
}

function nonSystemMessages(messages) {
  return messages.filter((m) => m && m.role !== "system" && m.role !== "developer")
}

function stripClosedBlocks(text) {
  const lines = String(text ?? "").split(/\r?\n/)
  const kept = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const xmlOpen = /^<([A-Za-z][A-Za-z0-9_.:-]*)>\s*$/.exec(line)
    if (xmlOpen) {
      const closeRe = new RegExp(`^</${xmlOpen[1]}>\\s*$`)
      let end = -1
      for (let j = i + 1; j < lines.length; j++) {
        if (closeRe.test(lines[j])) {
          end = j
          break
        }
      }
      if (end !== -1) {
        i = end + 1
        continue
      }
    }
    if (/^\[[^\]\n]+\]$/.test(line.trim())) {
      i += 1
      continue
    }
    kept.push(line)
    i += 1
  }
  return kept.join("\n").trim()
}

function normalizeForMatch(msg, allowStrip = false) {
  const role = msg?.role || ""
  const raw =
    typeof msg?.content === "string"
      ? msg.content
      : Array.isArray(msg?.content)
        ? msg.content
            .filter((p) => p?.type === "text" || p?.type === "input_text")
            .map((p) => p.text ?? "")
            .join("\n")
        : ""
  const text = (allowStrip ? stripClosedBlocks(raw) : raw).replace(/\{\{[A-Z0-9_]+_[0-9a-f]+\}\}/gi, "{{REDACTED}}")
  const toolCalls = Array.isArray(msg?.tool_calls)
    ? msg.tool_calls.map((tc) => `${tc.id || ""}:${tc.function?.name || ""}:${tc.function?.arguments || ""}`).join("|")
    : ""
  const toolCallId = msg?.tool_call_id || ""
  return sha256(`${role}\0${text}\0${toolCalls}\0${toolCallId}`)
}

function formatTranscript(msgs, systemText = "", isLastIndex = msgs.length - 1) {
  const blocks = []
  const lines = []
  if (systemText) lines.push(`System:\n${systemText}`)
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    const isLastUser = i === isLastIndex && m.role === "user"
    const { text, mediaBlocks } = extractMessageParts(m, isLastUser)
    if (m.role === "user") {
      if (text) lines.push(`User:\n${text}`)
      for (const mb of mediaBlocks) blocks.push(mb)
    } else if (m.role === "assistant") {
      const parts = []
      if (text) parts.push(text)
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          parts.push(`[called ${tc.function?.name || "tool"} ${tc.function?.arguments || "{}"} (${tc.id || ""})]`)
        }
      }
      if (parts.length) lines.push(`Assistant:\n${parts.join("\n")}`)
    } else if (m.role === "tool") {
      lines.push(`Tool result (${m.tool_call_id || ""}):\n${text}`)
    }
  }
  const combinedText = lines.join("\n\n")
  if (combinedText) blocks.unshift({ type: "text", text: combinedText })
  return blocks
}

function trimTranscriptToBudget(msgs, systemText, maxBytes = INPUT_BUDGET_BYTES) {
  const lastBlocks = formatTranscript([msgs.at(-1)], "", 0)
  const lastText = lastBlocks[0]?.type === "text" ? lastBlocks[0].text : ""
  const lastBytes = utf8Bytes(lastText)
  if (lastBytes >= maxBytes) {
    const tail = splitUtf8Chunks(lastText, maxBytes).at(-1) || ""
    const media = lastBlocks.filter((b) => b.type !== "text")
    return [...(tail ? [{ type: "text", text: tail }] : []), ...media]
  }
  const sysPrefix = systemText ? `System:\n${systemText}` : ""
  const sysBytes = utf8Bytes(sysPrefix)
  const full = formatTranscript(msgs, systemText)
  const fullText = full[0]?.type === "text" ? full[0].text : ""
  if (utf8Bytes(fullText) <= maxBytes) return full

  let remaining = maxBytes - lastBytes - 64
  const keptTurns = []
  for (let i = msgs.length - 2; i >= 0; i--) {
    const turnBlocks = formatTranscript([msgs[i]], "", -1)
    const turnText = turnBlocks[0]?.type === "text" ? turnBlocks[0].text : ""
    const b = utf8Bytes(turnText) + 2
    if (b <= remaining) {
      keptTurns.unshift(turnText)
      remaining -= b
    } else {
      break
    }
  }
  let keptSys = ""
  if (sysPrefix) {
    if (sysBytes + 2 <= remaining) {
      keptSys = sysPrefix
    } else if (remaining > 128) {
      keptSys = splitUtf8Chunks(sysPrefix, remaining - 32)[0] + "\n[...system prompt truncated...]"
    }
  }
  const parts = [keptSys, ...keptTurns, lastText].filter(Boolean)
  const media = lastBlocks.filter((b) => b.type !== "text")
  return [{ type: "text", text: parts.join("\n\n") }, ...media]
}

function formatSingleTurnBlocks(msgs) {
  const blocks = []
  const texts = []
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    const { text, mediaBlocks } = extractMessageParts(m, i === msgs.length - 1 && m.role === "user")
    if (text) texts.push(text)
    for (const mb of mediaBlocks) blocks.push(mb)
  }
  if (texts.length) blocks.unshift({ type: "text", text: texts.join("\n\n") })
  return blocks
}

function toNonNegInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

function hasTokenUsageFields(obj) {
  if (!obj || typeof obj !== "object") return false
  return (
    obj.inputTokens !== undefined ||
    obj.input_tokens !== undefined ||
    obj.prompt_tokens !== undefined ||
    obj.outputTokens !== undefined ||
    obj.output_tokens !== undefined ||
    obj.completion_tokens !== undefined ||
    obj.cachedReadTokens !== undefined ||
    obj.cached_read_tokens !== undefined ||
    obj.thoughtTokens !== undefined ||
    obj.thought_tokens !== undefined ||
    obj.prompt_tokens_details !== undefined ||
    obj.completion_tokens_details !== undefined
  )
}

export function buildUsageObject(usage, { usedHint = 0, allowUsedPromptFallback = true } = {}) {
  if (!usage || typeof usage !== "object") return undefined
  const hasOpenAiPrompt = usage.prompt_tokens !== undefined
  const rawInput = toNonNegInt(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens)
  const rawOutput = toNonNegInt(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens)
  const thought = toNonNegInt(usage.thoughtTokens ?? usage.thought_tokens ?? usage.completion_tokens_details?.reasoning_tokens)
  const cached = toNonNegInt(usage.cachedReadTokens ?? usage.cached_read_tokens ?? usage.prompt_tokens_details?.cached_tokens)
  const rawTotal = toNonNegInt(usage.totalTokens ?? usage.total_tokens)
  const used = toNonNegInt(usage.used ?? usedHint)

  const defaultPrompt = hasOpenAiPrompt ? rawInput : rawInput + cached
  const baseComp = thought > 0 ? Math.max(rawOutput, thought) : rawOutput
  const c1 = { p: defaultPrompt, c: baseComp }
  const c3 = !hasOpenAiPrompt && cached > 0 && rawInput >= cached ? { p: rawInput, c: baseComp } : null
  const c2 = thought > 0 && rawOutput > 0 ? { p: defaultPrompt, c: rawOutput + thought } : null
  const c4 =
    !hasOpenAiPrompt && cached > 0 && rawInput >= cached && thought > 0 && rawOutput > 0
      ? { p: rawInput, c: rawOutput + thought }
      : null

  const refTotal = rawTotal || used
  let chosen = c1
  if (refTotal > 0) {
    const exact = [c1, c3, c2, c4].find((cand) => cand && cand.p + cand.c === refTotal)
    if (exact) {
      chosen = exact
    } else if (c3 && Math.abs(c3.p + c3.c - refTotal) < Math.abs(c1.p + c1.c - refTotal)) {
      chosen = c3
    }
  }

  let prompt = chosen.p
  const completion = chosen.c
  if (cached > 0 && prompt < cached) {
    prompt = cached
  }
  if (allowUsedPromptFallback && prompt === 0 && used > completion) {
    prompt = used - completion
  }

  const total = rawTotal > 0 && rawTotal >= prompt + completion ? rawTotal : prompt + completion
  if (prompt === 0 && completion === 0 && total === 0) return undefined

  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(thought > 0 ? { completion_tokens_details: { reasoning_tokens: thought } } : {}),
  }
}

function extractTurnUsageDelta(rawUsage, turnState, usedHint = 0) {
  if (!rawUsage || typeof rawUsage !== "object") {
    return usedHint > 0 ? buildUsageObject({ used: usedHint }) : undefined
  }
  if (!hasTokenUsageFields(rawUsage)) {
    return buildUsageObject(rawUsage, { usedHint })
  }

  const prev = turnState?.lastTurnUsage
  const rawInput = toNonNegInt(rawUsage.inputTokens ?? rawUsage.input_tokens ?? rawUsage.prompt_tokens)
  const rawOutput = toNonNegInt(rawUsage.outputTokens ?? rawUsage.output_tokens ?? rawUsage.completion_tokens)
  const hasCached =
    rawUsage.cachedReadTokens !== undefined ||
    rawUsage.cached_read_tokens !== undefined ||
    rawUsage.prompt_tokens_details?.cached_tokens !== undefined
  const hasThought =
    rawUsage.thoughtTokens !== undefined ||
    rawUsage.thought_tokens !== undefined ||
    rawUsage.completion_tokens_details?.reasoning_tokens !== undefined
  const hasTotal = rawUsage.totalTokens !== undefined || rawUsage.total_tokens !== undefined

  const canCarryMissing =
    prev !== null && prev !== undefined && rawInput >= prev.inputTokens && rawOutput >= prev.outputTokens

  const cum = {
    inputTokens: rawInput,
    outputTokens: rawOutput,
    cachedReadTokens: hasCached
      ? toNonNegInt(
          rawUsage.cachedReadTokens ?? rawUsage.cached_read_tokens ?? rawUsage.prompt_tokens_details?.cached_tokens,
        )
      : canCarryMissing
        ? prev.cachedReadTokens
        : 0,
    thoughtTokens: hasThought
      ? toNonNegInt(
          rawUsage.thoughtTokens ?? rawUsage.thought_tokens ?? rawUsage.completion_tokens_details?.reasoning_tokens,
        )
      : canCarryMissing
        ? prev.thoughtTokens
        : 0,
    totalTokens: hasTotal
      ? toNonNegInt(rawUsage.totalTokens ?? rawUsage.total_tokens)
      : canCarryMissing
        ? prev.totalTokens
        : 0,
  }

  const isMonotonic =
    prev !== null &&
    prev !== undefined &&
    cum.inputTokens >= prev.inputTokens &&
    cum.outputTokens >= prev.outputTokens &&
    cum.cachedReadTokens >= prev.cachedReadTokens

  if (turnState) {
    turnState.lastTurnUsage = cum
  }

  if (isMonotonic) {
    const dInput = cum.inputTokens - prev.inputTokens
    const dOutput = cum.outputTokens - prev.outputTokens
    const dCached = cum.cachedReadTokens - prev.cachedReadTokens
    const dThought = Math.max(0, cum.thoughtTokens - prev.thoughtTokens)
    const dTotal =
      hasTotal && prev.totalTokens > 0 && cum.totalTokens >= prev.totalTokens ? cum.totalTokens - prev.totalTokens : 0
    if (dInput === 0 && dOutput === 0 && dCached === 0 && dThought === 0) {
      return undefined
    }
    const delta = {
      ...(rawUsage.prompt_tokens !== undefined ? { prompt_tokens: dInput } : { inputTokens: dInput }),
      outputTokens: dOutput,
      cachedReadTokens: dCached,
      thoughtTokens: dThought,
      ...(dTotal > 0 ? { totalTokens: dTotal } : {}),
    }
    if (dInput === 0 && dCached === 0) {
      return buildUsageObject(delta, { usedHint: 0, allowUsedPromptFallback: false })
    }
    return buildUsageObject(delta, { usedHint })
  }

  return buildUsageObject(rawUsage, { usedHint })
}

export function extractUsageFromUpdate(update, turnState = null) {
  if (!update || typeof update !== "object") return undefined
  const usedHint = toNonNegInt(update.used)
  const turnUsage = update._meta?.antigravity?.turnUsage
  if (turnUsage && typeof turnUsage === "object") {
    return extractTurnUsageDelta(turnUsage, turnState, usedHint)
  }
  const nested = update.usage ?? update._meta?.usage
  if (nested && typeof nested === "object") {
    return buildUsageObject(nested, { usedHint })
  }
  return buildUsageObject(update, { usedHint })
}

export function estimatePromptTokens(messages, tools) {
  let bytes = 0
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue
      bytes += 16
      const content = msg.content
      if (typeof content === "string") {
        bytes += utf8Bytes(content)
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!part || typeof part !== "object") continue
          if (part.type === "image_url" || part.type === "input_audio" || part.type === "image" || part.type === "audio") {
            bytes += 1032
          } else {
            bytes += utf8Bytes(part.text ?? part.content ?? "")
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          bytes += 16 + utf8Bytes(tc?.function?.name) + utf8Bytes(tc?.function?.arguments)
        }
      }
      if (msg.tool_call_id) {
        bytes += utf8Bytes(msg.tool_call_id)
      }
    }
  }
  if (Array.isArray(tools) && tools.length > 0) {
    try {
      bytes += utf8Bytes(JSON.stringify(tools))
    } catch {}
  }
  return Math.max(1, Math.ceil(bytes / 4))
}

function estimateCompletionTokens(text, reasoning, calls = []) {
  let bytes = utf8Bytes(text) + utf8Bytes(reasoning)
  if (Array.isArray(calls)) {
    for (const c of calls) {
      bytes += 16 + utf8Bytes(c?.name) + utf8Bytes(c?.argumentsJson)
    }
  }
  return bytes > 0 ? Math.max(1, Math.ceil(bytes / 4)) : 0
}

function sseChunk(id, model, created, delta, finishReason = null, usage = undefined) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

function jsonErrorResponse(err) {
  const status = err instanceof BridgeError ? err.status : 502
  const headers = {
    "content-type": "application/json",
    ...(err instanceof BridgeError ? err.headers : {}),
  }
  return new Response(
    JSON.stringify({
      error: {
        message: err?.message || "Antigravity ACP error",
        type: err?.kind || "api_error",
        ...(err?.resetsAt ? { resets_at: err.resetsAt } : {}),
        ...(err?.verificationUrl ? { verification_url: err.verificationUrl } : {}),
      },
    }),
    { status, headers },
  )
}

export function createOpenAiBridge(options = {}) {
  const parkedTurns = new Map()
  const activeCleanups = new Set()
  const carriedSessions = new Map() // accountDir -> Map<key, sessionEntry>

  function cleanupExpired() {
    const now = Date.now()
    const parkTimeoutMs = positiveIntEnv("AGY_ACP_PARK_TIMEOUT_MS", options.parkTimeoutMs ?? DEFAULT_PARK_TIMEOUT_MS)
    for (const [id, p] of parkedTurns.entries()) {
      if (now - p.lastActiveAt > parkTimeoutMs || !p.acp.alive()) {
        parkedTurns.delete(id)
        p.cleanup().catch(() => {})
      }
    }
    for (const [accDir, map] of carriedSessions.entries()) {
      for (const [k, s] of map.entries()) {
        if (now - s.updatedAt > SESSION_TTL_MS) map.delete(k)
      }
      if (map.size === 0) carriedSessions.delete(accDir)
    }
  }

  function rememberCarriedSession(accountDir, entry) {
    if (!entry?.sessionId) return
    let map = carriedSessions.get(accountDir)
    if (!map) {
      map = new Map()
      carriedSessions.set(accountDir, map)
    }
    const key = entry.sessionId
    map.delete(key)
    map.set(key, { ...entry, updatedAt: Date.now() })
    while (map.size > MAX_SESSIONS_PER_ACCOUNT) {
      const oldestKey = map.keys().next().value
      map.delete(oldestKey)
    }
  }

  function findCarriedSession(accountDir, { acpModelId, thoughtLevel, systemHash, toolsFingerprint, msgs }) {
    const map = carriedSessions.get(accountDir)
    if (!map || map.size === 0) return null
    const now = Date.now()
    let best = null
    for (const [k, s] of map.entries()) {
      if (now - s.updatedAt > SESSION_TTL_MS) {
        map.delete(k)
        continue
      }
      if (
        s.acpModelId !== acpModelId ||
        s.thoughtLevel !== thoughtLevel ||
        s.systemHash !== systemHash ||
        s.toolsFingerprint !== toolsFingerprint
      ) {
        continue
      }
      if (msgs.length <= s.messageHashes.length) continue
      let matches = true
      for (let i = 0; i < s.messageHashes.length; i++) {
        const strict = normalizeForMatch(msgs[i], false)
        const loose = normalizeForMatch(msgs[i], true)
        if (strict !== s.messageHashes[i].strict && loose !== s.messageHashes[i].loose) {
          matches = false
          break
        }
      }
      if (!matches) continue
      if (s.assistantHash) {
        if (msgs.length <= s.messageHashes.length + 1) continue
        const replyMsg = msgs[s.messageHashes.length]
        if (replyMsg?.role !== "assistant") continue
        const rStrict = normalizeForMatch(replyMsg, false)
        const rLoose = normalizeForMatch(replyMsg, true)
        if (rStrict !== s.assistantHash.strict && rLoose !== s.assistantHash.loose) continue
      }
      best = s
    }
    return best
  }

  function findMatchingParkedTurn(accountDir, msgs) {
    // Look for trailing `role: "tool"` messages (possibly followed by user messages)
    let firstToolIdx = msgs.length
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "tool") firstToolIdx = i
      else if (firstToolIdx < msgs.length) break
      else if (msgs[i].role !== "user" && msgs[i].role !== "system") break
    }
    if (firstToolIdx >= msgs.length) return null

    const assistantIdx = firstToolIdx - 1
    if (assistantIdx < 0 || msgs[assistantIdx].role !== "assistant") return null

    const toolMsgs = []
    const trailingUserMsgs = []
    for (let i = firstToolIdx; i < msgs.length; i++) {
      if (msgs[i].role === "tool") toolMsgs.push(msgs[i])
      else if (msgs[i].role === "user") trailingUserMsgs.push(msgs[i])
    }
    const toolAnswers = new Map()
    for (const tm of toolMsgs) {
      if (typeof tm.tool_call_id === "string" && tm.tool_call_id) {
        const { text } = extractMessageParts(tm, false)
        toolAnswers.set(tm.tool_call_id, text)
      }
    }
    if (toolAnswers.size === 0) return null

    for (const [parkId, parked] of parkedTurns.entries()) {
      if (parked.accountDir !== accountDir || !parked.acp.alive()) continue
      const neededIds = [...parked.pendingCalls.keys()]
      if (!neededIds.every((id) => toolAnswers.has(id))) continue
      if (assistantIdx < parked.prefixHashes.length) continue
      let prefixOk = true
      for (let i = 0; i < parked.prefixHashes.length; i++) {
        const strict = normalizeForMatch(msgs[i], false)
        const loose = normalizeForMatch(msgs[i], true)
        if (strict !== parked.prefixHashes[i].strict && loose !== parked.prefixHashes[i].loose) {
          prefixOk = false
          break
        }
      }
      if (!prefixOk) continue
      return { parkId, parked, toolAnswers, trailingUserMsgs, assistantIdx }
    }
    return null
  }

  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS
  const streamStartKeepaliveMs = options.streamStartKeepaliveMs ?? DEFAULT_STREAM_START_KEEPALIVE_MS

  function createTurnResponder({ stream, model, signal, estimatedPromptTokens = 0, onCancel }) {
    const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)
    let started = false
    let finished = false
    let heldWarning = null
    let hasRealContent = false
    let accText = ""
    let accReasoning = ""
    let latestUsage
    let latestUsageIsDetailed = false
    let controller = null
    let keepaliveTimer = null
    let startKeepaliveTimer = null
    let resolveResponse
    let resolveTurnDone
    let endedCleanly = false
    const encoder = new TextEncoder()

    const responsePromise = new Promise((res) => {
      resolveResponse = res
    })
    const turnDonePromise = new Promise((res) => {
      resolveTurnDone = res
    })

    const stopKeepalive = () => {
      if (startKeepaliveTimer) {
        clearTimeout(startKeepaliveTimer)
        startKeepaliveTimer = null
      }
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer)
        keepaliveTimer = null
      }
    }

    const sendRaw = (str) => {
      if (!stream || finished || !controller) return
      try {
        controller.enqueue(encoder.encode(str))
      } catch {}
    }

    const startStreamIfNeeded = (withKeepalive = true) => {
      if (!stream || started) return
      started = true
      if (startKeepaliveTimer) {
        clearTimeout(startKeepaliveTimer)
        startKeepaliveTimer = null
      }
      const readable = new ReadableStream({
        start(c) {
          controller = c
          c.enqueue(encoder.encode(sseChunk(id, model, created, { role: "assistant" })))
        },
        cancel() {
          if (finished) return
          finished = true
          stopKeepalive()
          signal?.removeEventListener?.("abort", onAbort)
          resolveTurnDone("cancelled")
          try {
            onCancel?.()
          } catch {}
        },
      })
      if (withKeepalive && keepaliveIntervalMs > 0 && !keepaliveTimer) {
        keepaliveTimer = setInterval(() => {
          sendRaw(": keepalive\n\n")
        }, keepaliveIntervalMs)
        keepaliveTimer.unref?.()
      }
      resolveResponse(
        new Response(readable, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          },
        }),
      )
    }

    function armKeepalive() {
      if (!stream || finished || started || streamStartKeepaliveMs <= 0 || startKeepaliveTimer) return
      startKeepaliveTimer = setTimeout(() => {
        startKeepaliveTimer = null
        if (!finished && !started) {
          startStreamIfNeeded()
          sendRaw(": keepalive\n\n")
        }
      }, streamStartKeepaliveMs)
      startKeepaliveTimer.unref?.()
    }

    const flushWarning = () => {
      if (heldWarning === null) return
      const w = heldWarning
      heldWarning = null
      hasRealContent = true
      accText += w.raw
      if (stream) {
        startStreamIfNeeded()
        sendRaw(sseChunk(id, model, created, { content: w.raw }))
      }
    }

    const onAbort = () => {
      if (finished) return
      fail(new BridgeError("Request aborted by client", { status: 499, kind: "cancelled" }))
      try {
        onCancel?.()
      } catch {}
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener?.("abort", onAbort, { once: true })

    function pushThought(text) {
      if (finished || !text) return
      flushWarning()
      hasRealContent = true
      accReasoning += text
      if (stream) {
        startStreamIfNeeded()
        sendRaw(sseChunk(id, model, created, { reasoning_content: text }))
      }
    }

    function pushText(text) {
      if (finished || !text) return
      const warnMatch = WARNING_CHUNK_RE.exec(text)
      if (warnMatch && heldWarning === null && !hasRealContent) {
        heldWarning = { raw: text, message: warnMatch[1].trim() }
        return
      }
      flushWarning()
      hasRealContent = true
      accText += text
      if (stream) {
        startStreamIfNeeded()
        sendRaw(sseChunk(id, model, created, { content: text }))
      }
    }

    function setUsage(u, { usedHint = 0, isBareUsed = false } = {}) {
      const normalized = buildUsageObject(u)
      if (!normalized) return
      if (!latestUsage) {
        latestUsage = normalized
        latestUsageIsDetailed = !isBareUsed
        return
      }
      if (isBareUsed) {
        if (latestUsageIsDetailed) return
        latestUsage = normalized
        return
      }
      if (!latestUsageIsDetailed) {
        latestUsage = normalized
        latestUsageIsDetailed = true
        return
      }

      const prevCached = latestUsage.prompt_tokens_details?.cached_tokens ?? 0
      const incCached = normalized.prompt_tokens_details?.cached_tokens ?? 0
      const mergedComp = latestUsage.completion_tokens + normalized.completion_tokens
      const mergedReason =
        (latestUsage.completion_tokens_details?.reasoning_tokens ?? 0) +
        (normalized.completion_tokens_details?.reasoning_tokens ?? 0)

      let mergedPrompt
      let mergedCached
      if (normalized.prompt_tokens === 0) {
        mergedPrompt = latestUsage.prompt_tokens
        mergedCached = prevCached
      } else {
        const isNewSubStep =
          usedHint > 0
            ? Math.abs(normalized.prompt_tokens + normalized.completion_tokens - usedHint) <=
              Math.abs(latestUsage.prompt_tokens + normalized.prompt_tokens + mergedComp - usedHint)
            : normalized.prompt_tokens >= latestUsage.prompt_tokens
        if (isNewSubStep) {
          mergedPrompt = normalized.prompt_tokens
          mergedCached = incCached
        } else {
          mergedPrompt = latestUsage.prompt_tokens + normalized.prompt_tokens
          mergedCached = prevCached + incCached
        }
      }

      latestUsage = {
        prompt_tokens: mergedPrompt,
        completion_tokens: mergedComp,
        total_tokens: mergedPrompt + mergedComp,
        ...(mergedCached > 0 ? { prompt_tokens_details: { cached_tokens: mergedCached } } : {}),
        ...(mergedReason > 0 ? { completion_tokens_details: { reasoning_tokens: mergedReason } } : {}),
      }
    }

    function resolveFinalUsage(calls = []) {
      const promptTokens =
        latestUsage && latestUsage.prompt_tokens > 0 ? latestUsage.prompt_tokens : Math.max(1, toNonNegInt(estimatedPromptTokens))
      const completionTokens =
        latestUsage && latestUsage.completion_tokens > 0
          ? latestUsage.completion_tokens
          : estimateCompletionTokens(accText, accReasoning, calls)
      const totalTokens =
        latestUsage &&
        latestUsage.prompt_tokens === promptTokens &&
        latestUsage.completion_tokens === completionTokens &&
        latestUsage.total_tokens >= promptTokens + completionTokens
          ? latestUsage.total_tokens
          : promptTokens + completionTokens
      return {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
        ...(latestUsage?.prompt_tokens_details ? { prompt_tokens_details: latestUsage.prompt_tokens_details } : {}),
        ...(latestUsage?.completion_tokens_details
          ? { completion_tokens_details: latestUsage.completion_tokens_details }
          : {}),
      }
    }

    function finishToolCalls(calls) {
      if (finished) return
      stopKeepalive()
      flushWarning()
      signal?.removeEventListener?.("abort", onAbort)

      const formatted = calls.map((c, idx) => ({
        index: idx,
        id: c.callId,
        type: "function",
        function: { name: c.name, arguments: c.argumentsJson },
      }))
      const finalUsage = resolveFinalUsage(calls)

      if (stream) {
        startStreamIfNeeded(false)
        for (const tc of formatted) {
          sendRaw(
            sseChunk(id, model, created, {
              tool_calls: [
                {
                  index: tc.index,
                  id: tc.id,
                  type: "function",
                  function: { name: tc.function.name, arguments: tc.function.arguments },
                },
              ],
            }),
          )
        }
        sendRaw(sseChunk(id, model, created, {}, "tool_calls", finalUsage))
        sendRaw("data: [DONE]\n\n")
        finished = true
        try {
          controller?.close()
        } catch {}
      } else {
        finished = true
        resolveResponse(
          new Response(
            JSON.stringify({
              id,
              object: "chat.completion",
              created,
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: accText || null,
                    ...(accReasoning ? { reasoning_content: accReasoning } : {}),
                    tool_calls: formatted.map(({ index: _i, ...rest }) => rest),
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: finalUsage,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        )
      }
      resolveTurnDone("tool_calls")
    }

    function finishEndTurn(stopReason = "stop", logDelta = "") {
      if (finished) return
      if (heldWarning !== null) {
        const msg = heldWarning.message
        heldWarning = null
        if (VERIFICATION_REQUIRED_TEXT_RE.test(msg)) {
          const info = classifyError({ message: msg, logDelta })
          fail(
            new BridgeError(info.message, {
              status: info.status,
              kind: info.kind,
              verificationUrl: info.verificationUrl,
            }),
          )
          return
        }
        const info = classifyError({ message: msg, logDelta })
        if (info.kind !== "acp_error" || /agent executor error|generating and executing|failed to construct executor/i.test(logDelta)) {
          fail(
            new BridgeError(info.message, {
              status: info.status,
              kind: info.kind,
              resetsAt: info.resetsAt,
              retryAfterSeconds: info.retryAfterSeconds,
              verificationUrl: info.verificationUrl,
            }),
          )
          return
        }
        accText += `\n⚠ ${msg}\n`
        if (stream) {
          startStreamIfNeeded()
          sendRaw(sseChunk(id, model, created, { content: `\n⚠ ${msg}\n` }))
        }
      }

      stopKeepalive()
      signal?.removeEventListener?.("abort", onAbort)

      const finishReason = stopReason === "max_tokens" ? "length" : "stop"
      const finalUsage = resolveFinalUsage()
      if (stream) {
        startStreamIfNeeded(false)
        sendRaw(sseChunk(id, model, created, {}, finishReason, finalUsage))
        sendRaw("data: [DONE]\n\n")
        finished = true
        endedCleanly = true
        try {
          controller?.close()
        } catch {}
      } else {
        finished = true
        endedCleanly = true
        resolveResponse(
          new Response(
            JSON.stringify({
              id,
              object: "chat.completion",
              created,
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: accText,
                    ...(accReasoning ? { reasoning_content: accReasoning } : {}),
                  },
                  finish_reason: finishReason,
                },
              ],
              usage: finalUsage,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        )
      }
      resolveTurnDone("end_turn")
    }

    function fail(err) {
      if (finished) return
      stopKeepalive()
      signal?.removeEventListener?.("abort", onAbort)
      const bridgeErr = err instanceof BridgeError ? err : new BridgeError(err?.message || String(err), { status: 502 })
      if (!started) {
        finished = true
        resolveResponse(jsonErrorResponse(bridgeErr))
      } else if (stream) {
        sendRaw(
          `data: ${JSON.stringify({
            error: {
              message: bridgeErr.message,
              type: bridgeErr.kind,
              ...(bridgeErr.resetsAt ? { resets_at: bridgeErr.resetsAt } : {}),
            },
          })}\n\n`,
        )
        sendRaw("data: [DONE]\n\n")
        finished = true
        try {
          controller?.close()
        } catch {}
      } else {
        finished = true
      }
      resolveTurnDone("error")
    }

    return {
      responsePromise,
      turnDonePromise,
      pushThought,
      pushText,
      setUsage,
      armKeepalive,
      finishToolCalls,
      finishEndTurn,
      fail,
      hasHeldWarning: () => heldWarning !== null,
      isFinished: () => finished,
      didEndCleanly: () => endedCleanly,
      getFinalText: () => accText,
    }
  }

  async function handle(accountDir, input, init, pluginOptions = {}) {
    cleanupExpired()
    let parsed
    try {
      parsed = await parseRequest(input, init)
    } catch (err) {
      return jsonErrorResponse(err)
    }

    if (!accountDir) {
      return jsonErrorResponse(
        new BridgeError("Antigravity ACP account is not configured. Sign in with Google in Magpie.", {
          status: 401,
          kind: "auth_required",
        }),
      )
    }

    const { body, headers, signal } = parsed
    const requestedModel = typeof body.model === "string" ? body.model : ""
    const stream = Boolean(body.stream)
    const estimatedPromptTokens = estimatePromptTokens(body.messages, body.tools)
    const msgs = nonSystemMessages(body.messages)
    if (msgs.length === 0) {
      return jsonErrorResponse(
        new BridgeError("Request must contain at least one non-system message", {
          status: 400,
          kind: "invalid_request",
        }),
      )
    }

    let normalizedTools
    try {
      normalizedTools = normalizeOpenAiTools(body.tools, body.tool_choice, MCP_SERVER_NAME)
    } catch (err) {
      return jsonErrorResponse(err)
    }

    // 1. Check if this request continues a parked live ACP tool-call turn.
    const parkedMatch = findMatchingParkedTurn(accountDir, msgs)
    if (parkedMatch) {
      const { parkId, parked, toolAnswers, trailingUserMsgs, assistantIdx } = parkedMatch
      parkedTurns.delete(parkId)
      if (parked.parkTimer) {
        clearTimeout(parked.parkTimer)
        parked.parkTimer = null
      }
      parked.parkId = null

      const responder = createTurnResponder({
        stream,
        model: requestedModel || parked.requestedModel,
        signal,
        estimatedPromptTokens,
        onCancel: () => {
          parked.cleanup().catch(() => {})
        },
      })
      if (responder.isFinished()) {
        return responder.responsePromise
      }
      responder.armKeepalive()
      parked.activeResponder = responder
      parked.lastActiveAt = Date.now()
      parked.armTurnTimeout?.()
      parked.prefixHashes = msgs.slice(0, assistantIdx + 1).map((m) => ({
        strict: normalizeForMatch(m, false),
        loose: normalizeForMatch(m, true),
      }))
      parked.latestMsgs = msgs
      parked.lastMsgsCount = msgs.length

      // Resolve pending MCP tools/call requests in the live agy process.
      const pendingEntries = [...parked.pendingCalls.entries()]
      parked.pendingCalls.clear()
      const trailingText = trailingUserMsgs
        .map((um) => extractMessageParts(um, um === trailingUserMsgs.at(-1)).text)
        .filter(Boolean)
        .join("\n\n")

      for (let i = 0; i < pendingEntries.length; i++) {
        const [callId] = pendingEntries[i]
        let answer = toolAnswers.get(callId) ?? ""
        if (trailingText && i === pendingEntries.length - 1) {
          answer = answer
            ? `${answer}\n\n[User follow-up after tool result]:\n${trailingText}`
            : trailingText
        }
        parked.mcp.resolveToolCall(callId, answer)
      }

      return responder.responsePromise
    }

    // 2. New or carried-over ACP session.
    const agyPath = findAgy({ env: options.env || process.env, agyPath: options.agyPath })
    if (!agyPath) {
      return jsonErrorResponse(
        new BridgeError("Antigravity CLI (agy) not found on this machine.", {
          status: 503,
          kind: "not_installed",
        }),
      )
    }
    const agyVer = await getAgyVersion(agyPath, { env: options.env || process.env })
    if (agyVer && !versionAtLeast(agyVer, MIN_AGY_VERSION)) {
      return jsonErrorResponse(
        new BridgeError(oldAgyError(agyVer, agyPath, MIN_AGY_VERSION), {
          status: 503,
          kind: "outdated_cli",
        }),
      )
    }

    const cachedCatalog = readCachedModels(accountDir)
    const { acpModelId, thoughtLevel } = resolveModelAndEffort(
      requestedModel,
      cachedCatalog?.models || [],
      body,
      headers.effort,
    )

    let systemText
    let fullBlocks
    try {
      systemText = extractSystemText(body.messages)
      fullBlocks = formatTranscript(msgs, systemText)
    } catch (err) {
      return jsonErrorResponse(err)
    }

    const systemHash = sha256(systemText)
    const toolsFingerprint = sha256(
      JSON.stringify(normalizedTools.tools.map((t) => ({ name: t.name, inputSchema: t.inputSchema }))),
    )
    const canCarry =
      pluginOptions.sessionCarry !== false &&
      process.env.AGY_ACP_CARRY !== "0" &&
      !headers.session?.includes("no-carry")

    const carried = canCarry
      ? findCarriedSession(accountDir, {
          acpModelId,
          thoughtLevel,
          systemHash,
          toolsFingerprint,
          msgs,
        })
      : null

    const turnTimeoutMs = positiveIntEnv(
      "AGY_ACP_TURN_TIMEOUT_MS",
      options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
    )
    const parkTimeoutMs = positiveIntEnv(
      "AGY_ACP_PARK_TIMEOUT_MS",
      options.parkTimeoutMs ?? DEFAULT_PARK_TIMEOUT_MS,
    )
    const maxParked = positiveIntEnv("AGY_ACP_MAX_PARKED", options.maxParked ?? DEFAULT_MAX_PARKED)

    ensureAccountSubdirs(accountDir)
    const cwd = path.join(accountDir, "workspace")
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-agy-acp-log-"))
    const logFile = path.join(logDir, "session.log")

    let mcp = null
    let acp = null
    let turnState = null
    let batchTimer = null
    let activeTurnTimer = null
    let cleanedUp = false
    const sessionAbort = new AbortController()

    const clearTurnTimeout = () => {
      if (activeTurnTimer) {
        clearTimeout(activeTurnTimer)
        activeTurnTimer = null
      }
    }

    const fullCleanup = async () => {
      if (cleanedUp) return
      cleanedUp = true
      activeCleanups.delete(fullCleanup)
      clearTurnTimeout()
      if (batchTimer) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
      if (turnState?.parkTimer) {
        clearTimeout(turnState.parkTimer)
        turnState.parkTimer = null
      }
      if (turnState?.parkId) {
        parkedTurns.delete(turnState.parkId)
        turnState.parkId = null
      }
      try { sessionAbort.abort() } catch {}
      try { acp?.close() } catch {}
      try { await mcp?.close() } catch {}
      try { fs.rmSync(logDir, { recursive: true, force: true }) } catch {}
    }
    activeCleanups.add(fullCleanup)

    let responder
    const armTurnTimeout = () => {
      clearTurnTimeout()
      if (turnTimeoutMs > 0 && !cleanedUp) {
        activeTurnTimer = setTimeout(() => {
          activeTurnTimer = null
          const timeoutErr = new BridgeError("agy ACP timeout on session/prompt", {
            status: 504,
            kind: "timeout",
          })
          if (turnState?.activeResponder) turnState.activeResponder.fail(timeoutErr)
          else responder.fail(timeoutErr)
          fullCleanup().catch(() => {})
        }, turnTimeoutMs)
        activeTurnTimer.unref?.()
      }
    }

    responder = createTurnResponder({
      stream,
      model: requestedModel || acpModelId || "agy-acp",
      signal,
      estimatedPromptTokens,
      onCancel: () => {
        fullCleanup().catch(() => {})
      },
    })
    if (cleanedUp) {
      return responder.responsePromise
    }

    // Fire up the ACP session asynchronously and stream into `responder`.
    ;(async () => {
      try {
        const hasTools = normalizedTools.tools.length > 0
        const { hookEnv } = await ensureWorkspaceHooks(cwd, {
          allowedTools: [`mcp_${MCP_SERVER_NAME}_*`],
        })
        const isolated = await ensureIsolatedGeminiDir(accountDir)

        let batchCalls = []

        const flushToolBatch = () => {
          batchTimer = null
          if (!turnState || batchCalls.length === 0) return
          if (turnState.activeResponder.isFinished() || cleanedUp) {
            batchCalls.length = 0
            fullCleanup().catch(() => {})
            return
          }
          clearTurnTimeout()
          const calls = batchCalls.splice(0, batchCalls.length)
          for (const c of calls) {
            turnState.pendingCalls.set(c.callId, c)
          }
          turnState.lastActiveAt = Date.now()
          while (parkedTurns.size >= maxParked) {
            const oldestId = parkedTurns.keys().next().value
            const oldest = parkedTurns.get(oldestId)
            parkedTurns.delete(oldestId)
            oldest?.cleanup?.().catch(() => {})
          }
          const parkId = randomUUID()
          turnState.parkId = parkId
          turnState.parkTimer = setTimeout(() => {
            if (parkedTurns.delete(parkId)) {
              turnState.parkId = null
              turnState.cleanup().catch(() => {})
            }
          }, parkTimeoutMs)
          turnState.parkTimer.unref?.()
          parkedTurns.set(parkId, turnState)
          turnState.activeResponder.finishToolCalls(calls)
        }

        if (hasTools) {
          mcp = await createMcpToolServer({
            serverName: MCP_SERVER_NAME,
            tools: normalizedTools.tools,
            shortToOriginal: normalizedTools.shortToOriginal,
            parkTimeoutMs,
            onToolCall: (call) => {
              if (!turnState) return
              if (turnState.activeResponder.isFinished() || cleanedUp) {
                fullCleanup().catch(() => {})
                return
              }
              batchCalls.push(call)
              if (body.parallel_tool_calls === false) {
                if (batchTimer) {
                  clearTimeout(batchTimer)
                  batchTimer = null
                }
                flushToolBatch()
              } else if (!batchTimer) {
                batchTimer = setTimeout(flushToolBatch, TOOL_BATCH_WINDOW_MS)
                batchTimer.unref?.()
              }
            },
            onToolCallDisconnect: () => {
              if (turnState?.parkId && parkedTurns.has(turnState.parkId)) {
                fullCleanup().catch(() => {})
              }
            },
          })
          if (cleanedUp) {
            try { await mcp?.close() } catch {}
            return
          }
        }

        const childEnv = {
          ...accountEnv(accountDir, options.env || process.env),
          ...(hookEnv || {}),
        }

        acp = await openAgyAcp({
          agyPath,
          geminiDir: isolated.geminiDir,
          appDataDir: isolated.appDataDir,
          env: childEnv,
          cwd,
          logFile,
          useG1Credits: Boolean(pluginOptions.useG1Credits),
          trustedWorkspaces: [cwd],
          allowMcpServers: hasTools ? [MCP_SERVER_NAME] : [],
          onNotification: (msg) => {
            if (!turnState || msg.method !== "session/update") return
            const update = msg.params?.update
            if (!update || typeof update !== "object") return
            const kind = update.sessionUpdate
            if (kind === "agent_thought_chunk") {
              const txt = update.content?.text ?? update.text ?? ""
              turnState.activeResponder.pushThought(txt)
            } else if (kind === "agent_message_chunk") {
              const txt = update.content?.text ?? update.text ?? ""
              turnState.activeResponder.pushText(txt)
            } else if (kind === "usage_update") {
              const u = extractUsageFromUpdate(update, turnState)
              if (u) {
                const isBareUsed =
                  !update._meta?.antigravity?.turnUsage &&
                  !update.usage &&
                  !update._meta?.usage &&
                  !hasTokenUsageFields(update)
                turnState.activeResponder.setUsage(u, { usedHint: toNonNegInt(update.used), isBareUsed })
              }
            }
          },
          onExit: () => {
            if (batchTimer) {
              clearTimeout(batchTimer)
              batchTimer = null
            }
            if (turnState && !turnState.activeResponder.isFinished()) {
              const logDelta = acp?.readLogDelta() || ""
              const info = classifyError({
                message: acp?.stderr() || "Antigravity ACP exited unexpectedly",
                logDelta,
              })
              turnState.activeResponder.fail(
                new BridgeError(info.message, {
                  status: info.status,
                  kind: info.kind,
                  resetsAt: info.resetsAt,
                  retryAfterSeconds: info.retryAfterSeconds,
                  verificationUrl: info.verificationUrl,
                }),
              )
            }
          },
        })

        if (cleanedUp) {
          try { acp?.close() } catch {}
          return
        }

        const mcpServers = mcp ? [mcp.mcpServerEntry] : []
        const isLazyMcp = Boolean(mcp && acp.agentVersion && versionAtLeast(acp.agentVersion, LAZY_MCP_MIN_VERSION))
        const serverNames = mcp ? [MCP_SERVER_NAME] : []

        let sessionResult = null
        let sessionId = null
        let promptBlocks = fullBlocks

        if (carried?.sessionId) {
          const resumeParams = isLazyMcp
            ? withEagerMcpServers({ sessionId: carried.sessionId, cwd, mcpServers }, serverNames)
            : { sessionId: carried.sessionId, cwd, mcpServers }
          const caps = acp.init?.agentCapabilities?.sessionCapabilities || {}
          try {
            if (caps.resume) {
              sessionResult = await acp.call("session/resume", resumeParams)
              sessionId = carried.sessionId
            } else if (caps.load || acp.init?.agentCapabilities?.loadSession) {
              sessionResult = await acp.call("session/load", resumeParams)
              sessionId = carried.sessionId
            }
          } catch {
            if (cleanedUp) return
            carriedSessions.get(accountDir)?.delete(carried.sessionId)
            sessionResult = null
            sessionId = null
          }
          if (sessionResult) {
            const skipCount = carried.assistantHash
              ? carried.messageHashes.length + 1
              : carried.messageHashes.length
            promptBlocks = formatSingleTurnBlocks(msgs.slice(skipCount))
          }
        }

        if (!sessionResult) {
          const fullTextBytes = fullBlocks
            .filter((b) => b.type === "text")
            .reduce((sum, b) => sum + utf8Bytes(b.text), 0)

          if (fullTextBytes > INPUT_BUDGET_BYTES && canSeed() && process.env.AGY_ACP_SEED !== "0") {
            const { seedSteps, finalPromptBlocks } = buildSeedSteps(msgs, systemText, extractMessageParts)
            if (seedSteps.length > 0) {
              let seededId = null
              try {
                seededId = writeSeededConversation(accountDir, seedSteps, { cwd })
              } catch {
                seededId = null
              }
              if (seededId) {
                const seedResumeParams = isLazyMcp
                  ? withEagerMcpServers({ sessionId: seededId, cwd, mcpServers }, serverNames)
                  : { sessionId: seededId, cwd, mcpServers }
                const caps = acp.init?.agentCapabilities?.sessionCapabilities || {}
                try {
                  if (caps.resume) {
                    sessionResult = await acp.call("session/resume", seedResumeParams)
                    sessionId = seededId
                  } else if (caps.load || acp.init?.agentCapabilities?.loadSession) {
                    sessionResult = await acp.call("session/load", seedResumeParams)
                    sessionId = seededId
                  }
                } catch {
                  if (cleanedUp) return
                  sessionResult = null
                  sessionId = null
                }
                if (sessionResult) {
                  promptBlocks = finalPromptBlocks
                } else {
                  deleteSeededConversation(accountDir, seededId)
                }
              }
            }
          }

          if (!sessionResult) {
            if (fullTextBytes > INPUT_BUDGET_BYTES) {
              promptBlocks = trimTranscriptToBudget(msgs, systemText)
            }
            const newParams = isLazyMcp
              ? withEagerMcpServers({ cwd, mcpServers }, serverNames)
              : { cwd, mcpServers }
            sessionResult = await acp.call("session/new", newParams)
            sessionId = sessionResult?.sessionId
          }
        }

        const modelOpt = findModelOption(sessionResult?.configOptions)
        let currentOpts = sessionResult?.configOptions
        if (acpModelId && modelOpt && modelOpt.currentValue !== acpModelId) {
          const switched = await acp
            .call("session/set_config_option", { sessionId, configId: modelOpt.id, value: acpModelId })
            .catch(() => null)
          if (switched?.configOptions) currentOpts = switched.configOptions
        }

        const thoughtOpt = findThoughtOption(currentOpts)
        if (thoughtLevel && thoughtOpt && thoughtOpt.currentValue !== thoughtLevel) {
          await acp
            .call("session/set_config_option", { sessionId, configId: thoughtOpt.id, value: thoughtLevel })
            .catch(() => null)
        }

        turnState = {
          accountDir,
          requestedModel: requestedModel || acpModelId || "agy-acp",
          sessionId,
          acp,
          mcp,
          activeResponder: responder,
          pendingCalls: new Map(),
          prefixHashes: msgs.map((m) => ({
            strict: normalizeForMatch(m, false),
            loose: normalizeForMatch(m, true),
          })),
          latestMsgs: msgs,
          lastMsgsCount: msgs.length,
          lastActiveAt: Date.now(),
          lastTurnUsage: null,
          armTurnTimeout,
          clearTurnTimeout,
          cleanup: fullCleanup,
        }

        turnState.activeResponder.armKeepalive()
        armTurnTimeout()
        const promptResult = await acp.call(
          "session/prompt",
          { sessionId, prompt: promptBlocks },
          { timeoutMs: 0, signal: sessionAbort.signal },
        )
        clearTurnTimeout()

        if (batchTimer) {
          clearTimeout(batchTimer)
          batchTimer = null
        }
        // If there were leftover batch calls at prompt completion, flush them first.
        if (batchCalls.length > 0) flushToolBatch()

        if (promptResult?.usage) {
          const u = extractTurnUsageDelta(promptResult.usage, turnState)
          if (u) turnState.activeResponder.setUsage(u, { usedHint: 0, isBareUsed: false })
        }

        const logDelta = acp.readLogDelta()
        turnState.activeResponder.finishEndTurn(promptResult?.stopReason || "stop", logDelta)

        if (canCarry && sessionId && turnState.activeResponder.didEndCleanly()) {
          const baseMsgs = turnState.latestMsgs || msgs
          const carriedHashes = baseMsgs.map((m) => ({
            strict: normalizeForMatch(m, false),
            loose: normalizeForMatch(m, true),
          }))
          const assistantMsg = { role: "assistant", content: turnState.activeResponder.getFinalText() }
          const assistantHash = {
            strict: normalizeForMatch(assistantMsg, false),
            loose: normalizeForMatch(assistantMsg, true),
          }
          rememberCarriedSession(accountDir, {
            sessionId,
            acpModelId,
            thoughtLevel,
            systemHash,
            toolsFingerprint,
            messageHashes: carriedHashes,
            assistantHash,
          })
        }

        const caps = acp.init?.agentCapabilities?.sessionCapabilities || {}
        if (sessionId && caps.close && !canCarry) {
          await acp.call("session/close", { sessionId }).catch(() => {})
        }
        await fullCleanup()
      } catch (err) {
        const logDelta = acp?.readLogDelta?.() || ""
        const info =
          err instanceof BridgeError
            ? err
            : classifyError({
                message: err?.message || String(err),
                code: err?.code,
                logDelta,
              })
        const bridgeErr =
          info instanceof BridgeError
            ? info
            : new BridgeError(info.message, {
                status: info.status,
                kind: info.kind,
                resetsAt: info.resetsAt,
                retryAfterSeconds: info.retryAfterSeconds,
                verificationUrl: info.verificationUrl,
              })
        if (turnState?.activeResponder) {
          turnState.activeResponder.fail(bridgeErr)
        } else {
          responder.fail(bridgeErr)
        }
        await fullCleanup()
      }
    })()

    return responder.responsePromise
  }

  async function closeAll() {
    for (const cleanup of [...activeCleanups]) {
      await cleanup().catch(() => {})
    }
    for (const [id, p] of parkedTurns.entries()) {
      parkedTurns.delete(id)
      await p.cleanup().catch(() => {})
    }
    carriedSessions.clear()
  }

  return {
    handle,
    closeAll,
    _parkedCount: () => parkedTurns.size,
  }
}
