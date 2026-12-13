import { isIP } from "node:net"

export const VERIFY_ADVICE = "this Google account needs to be verified"
export const SHAPE_REFUSED_HEADER = "X-Magpie-Shape-Refused"

export const LICENSE_REFUSED_MESSAGE =
  'Google refuses this Google account for Antigravity (403 #3501: "You do not have a valid license of this product"). Update agy and sign in with a personal Google account (@gmail.com), or check VPN/region settings.'
export const ACCOUNT_DISABLED_MESSAGE =
  'Google has disabled this account\'s access to Antigravity for violating Terms of Service (HTTP 403). Submit an appeal with Google before using this account again.'

export const WARNING_CHUNK_RE = /^\r?\n?⚠ ([^\r\n]+)\r?\n$/
export const VERIFICATION_REQUIRED_TEXT_RE = /^Verification Required$/i

const MAX_RELATIVE_RESET_MS = 8 * 24 * 60 * 60 * 1000
const RELATIVE_RESET_RE =
  /\b(?:resets?|retry(?:\s+after)?|try\s+again)\s+(?:in\s+)?(?:~\s*|about\s+)?(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?(?=$|[\s.,;!?)])/i
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g

const AUTH_RE =
  /\bauthentication required\b|\bnot (?:logged|signed) in(?:to)?\b|\bunauthenticated\b|\bsign[- ]?in required\b|\binvalid_grant\b|\bauth(?:entication)?_required\b/i
const LICENSE_RE = /valid license of this product|\(#3501\)/i
const DISABLED_RE =
  /PERMISSION_DENIED\s*\(code 403\):\s*This service has been disabled in this account for violation of Terms of Service/i
const VERIFY_RE =
  /VALIDATION_REQUIRED|please verify your account in your browser to continue|verification required\.?\s*please complete verification|verify your account to continue|^Verification Required$/i
const QUOTA_RE =
  /you have exhausted your quota|prepaid balance is insufficient|\b(?:individual|third[- ]?party|subscription|model|daily|weekly|monthly)\s+quota\s+(?:reached|exhausted|exceeded)\b|\bexceeded\s+(?:the\s+|your\s+)?(?:individual|third[- ]?party|subscription|model|daily|weekly|monthly)\s+quota\b|\busage[\s_-]?limit[\s_-]?(?:reached|exceeded)\b|(?<![A-Z_])(?:QUOTA_EXHAUSTED|SUBSCRIPTION_QUOTA_EXHAUSTED|MODEL_QUOTA_EXHAUSTED|GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED|SPEND_CAP_REACHED)\b/i
const OVERLOADED_RE =
  /\b(?:MODEL_CAPACITY_EXHAUSTED|CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|RATE_LIMITED|RATE_LIMIT_EXCEEDED)\b|\b(?:model|server|service)\s+overloaded\b|\brate[- ]?limit(?:ed| exceeded)?\b/i
const PROXY_CONNECT_RE = /\b(?:proxyconnect|socks connect) tcp[46]?:\s*(?:dial tcp[46]?\s+((?:[a-z0-9.-]+|\[[a-f0-9:.]+\]):\d{1,5})(?:->[^:\s]+)?:\s*)?(.+)$/i
const TRANSPORT_RE =
  /\b(?:dial tcp[46]?|read tcp[46]?|TLS handshake timeout|context deadline exceeded|i\/o timeout|timed out|connection refused|actively refused|no such host|network is unreachable|no route to host|host is down|connection reset by peer|unexpected EOF|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENETUNREACH|EHOSTUNREACH)\b|:\s*EOF\s*$/i

export class BridgeError extends Error {
  constructor(message, { status = 500, kind = "internal", headers = {}, resetsAt, retryAfterSeconds, verificationUrl, shapeRefused = false } = {}) {
    super(message)
    this.name = "BridgeError"
    this.status = status
    this.kind = kind
    this.headers = { ...headers }
    if (shapeRefused) this.headers[SHAPE_REFUSED_HEADER] = "1"
    if (retryAfterSeconds !== undefined) this.headers["Retry-After"] = String(retryAfterSeconds)
    this.resetsAt = resetsAt
    this.retryAfterSeconds = retryAfterSeconds
    this.verificationUrl = verificationUrl
    this.shapeRefused = Boolean(shapeRefused)
  }
}

export function shapeRefused(message) {
  return new BridgeError(message, { status: 400, kind: "shape_refused", shapeRefused: true })
}

function helpLinkIn(said) {
  if (!/VALIDATION_REQUIRED/.test(said)) return ""
  for (const [obj] of said.matchAll(/\{[^{}]*"url"\s*:\s*"https:\/\/[^"]+"[^{}]*\}/g)) {
    const url = /"url"\s*:\s*"(https:\/\/[^"\s\\<>]+)"/.exec(obj)?.[1] || ""
    const desc = /"description"\s*:\s*"([^"]*)"/.exec(obj)?.[1] || ""
    if (!url || /^\s*learn more\s*$/i.test(desc)) continue
    try {
      if (new URL(url).hostname === "support.google.com") continue
    } catch {
      continue
    }
    return url
  }
  return ""
}

export function validationUrlFromText(text) {
  const said = String(text ?? "").replace(/\\u0026/g, "&").replace(/&amp;/g, "&")
  const named = (key) => new RegExp(`"?${key}"?\\s*[:=]\\s*"?(https://[^\\s"'\\\\<>]+)`, "i").exec(said)?.[1]
  const raw =
    named("validation_?link") ||
    named("validation_?url") ||
    helpLinkIn(said) ||
    /in your browser to continue:\s*(https:\/\/[^\s"'\\<>]+)/i.exec(said)?.[1] ||
    /(https:\/\/accounts\.google\.com\/[^\s"'\\<>]+)/i.exec(said)?.[1] ||
    ""
  const trimmed = raw.replace(/[).,;\]}]+$/, "")
  if (!trimmed || trimmed.length > 2048) return null
  try {
    const u = new URL(trimmed)
    return u.protocol === "https:" && u.host ? u.href : null
  } catch {
    return null
  }
}

export function parseResetTime(text, nowMs = Date.now()) {
  if (typeof text !== "string" || !text) return {}
  for (const raw of text.match(ISO_TIMESTAMP_RE) ?? []) {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms) && ms > nowMs && ms - nowMs <= MAX_RELATIVE_RESET_MS) {
      const retryAfterSeconds = Math.max(1, Math.ceil((ms - nowMs) / 1000))
      return { resetsAt: new Date(ms).toISOString(), retryAfterSeconds }
    }
  }
  const match = RELATIVE_RESET_RE.exec(text)
  if (match && (match[1] !== undefined || match[2] !== undefined || match[3] !== undefined || match[4] !== undefined)) {
    const days = Number(match[1] ?? 0)
    const hours = Number(match[2] ?? 0)
    const minutes = Number(match[3] ?? 0)
    const seconds = Number(match[4] ?? 0)
    const delayMs = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000
    if (Number.isSafeInteger(delayMs) && delayMs > 0 && delayMs <= MAX_RELATIVE_RESET_MS) {
      return {
        resetsAt: new Date(nowMs + delayMs).toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil(delayMs / 1000)),
      }
    }
  }
  return {}
}

function sanitizeProxyHost(raw) {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  const idx = trimmed.lastIndexOf(":")
  if (idx <= 0) return undefined
  const host = trimmed.slice(0, idx)
  const port = Number(trimmed.slice(idx + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  if (host.startsWith("[") && host.endsWith("]")) {
    return isIP(host.slice(1, -1)) === 6 ? `${host}:${port}` : undefined
  }
  if (isIP(host) === 4 || /^[a-z0-9.-]+$/i.test(host)) return `${host}:${port}`
  return undefined
}

export function classifyError({ message = "", code, logDelta = "", statusHint, nowMs = Date.now() } = {}) {
  const combined = [String(message ?? ""), String(logDelta ?? "")].filter(Boolean).join("\n")

  if (code === -32000 || AUTH_RE.test(combined)) {
    return {
      status: 401,
      kind: "auth_required",
      message: message || "Antigravity account is not signed in or session expired. Sign in again in Magpie.",
    }
  }

  if (VERIFY_RE.test(combined)) {
    const verificationUrl = validationUrlFromText(combined)
    const msg = verificationUrl
      ? `Google wants this account verified before Antigravity serves it again — ${VERIFY_ADVICE}: open ${verificationUrl} in a browser signed in to this account, verify it, then try again.`
      : `Google wants this account verified before Antigravity serves it again — ${VERIFY_ADVICE}. Verify in the Antigravity app or Gemini CLI signed in to this account, then try again.`
    return {
      status: 403,
      kind: "verification_required",
      message: msg,
      ...(verificationUrl ? { verificationUrl } : {}),
    }
  }

  if (DISABLED_RE.test(combined)) {
    return { status: 403, kind: "account_disabled", message: ACCOUNT_DISABLED_MESSAGE }
  }

  if (LICENSE_RE.test(combined)) {
    return { status: 403, kind: "license_refused", message: LICENSE_REFUSED_MESSAGE }
  }

  if (QUOTA_RE.test(combined)) {
    const reset = parseResetTime(combined, nowMs)
    return {
      status: 429,
      kind: "quota_exhausted",
      message: message || "Antigravity quota exhausted.",
      ...reset,
    }
  }

  if (OVERLOADED_RE.test(combined)) {
    const reset = parseResetTime(combined, nowMs)
    return {
      status: 429,
      kind: "overloaded",
      message: message || "Antigravity model or capacity temporarily overloaded.",
      ...reset,
    }
  }

  const proxyMatch = PROXY_CONNECT_RE.exec(combined)
  if (proxyMatch) {
    const proxy = sanitizeProxyHost(proxyMatch[1])
    return {
      status: 502,
      kind: "proxy_error",
      message: `Antigravity upstream unreachable via outbound proxy${proxy ? ` ${proxy}` : ""}: ${proxyMatch[2].trim()}`,
    }
  }

  if (TRANSPORT_RE.test(combined)) {
    return {
      status: 502,
      kind: "transport_error",
      message: message || "Antigravity upstream network error.",
    }
  }

  return {
    status: statusHint || 502,
    kind: "acp_error",
    message: message || "Antigravity ACP request failed.",
  }
}

export function isSignInRequiredError(error) {
  if (!error) return false
  if (error.code === -32000) return true
  return AUTH_RE.test(String(error.message ?? error))
}
