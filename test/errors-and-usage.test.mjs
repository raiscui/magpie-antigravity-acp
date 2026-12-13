import assert from "node:assert/strict"
import test from "node:test"
import { classifyError, validationUrlFromText, VERIFY_ADVICE } from "../src/errors.mjs"
import { foldModels, resolveModelAndEffort, toMagpieModelEntry } from "../src/models.mjs"
import { parseUsageReport } from "../src/usage.mjs"

test("classifyError handles verification, quota with resetsAt, overloaded, and proxy errors", () => {
  const verify = classifyError({
    message: "Verification Required",
    logDelta:
      'VALIDATION_REQUIRED {"url":"https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini"}',
  })
  assert.equal(verify.status, 403)
  assert.equal(verify.kind, "verification_required")
  assert.ok(verify.message.includes(VERIFY_ADVICE))
  assert.ok(verify.verificationUrl.startsWith("https://accounts.google.com/v3/signin/continue?"))

  const quota = classifyError({
    message: "You have exhausted your quota. Resets in 2h 30m.",
    nowMs: 1_700_000_000_000,
  })
  assert.equal(quota.status, 429)
  assert.equal(quota.kind, "quota_exhausted")
  assert.equal(quota.retryAfterSeconds, 9000)
  assert.equal(quota.resetsAt, new Date(1_700_000_000_000 + 9_000_000).toISOString())

  const overloaded = classifyError({ message: "MODEL_CAPACITY_EXHAUSTED" })
  assert.equal(overloaded.status, 429)
  assert.equal(overloaded.kind, "overloaded")

  const proxy = classifyError({
    message: "proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused",
  })
  assert.equal(proxy.status, 502)
  assert.equal(proxy.kind, "proxy_error")
  assert.ok(proxy.message.includes("127.0.0.1:7890"))

  assert.equal(
    validationUrlFromText('validation_url: "https://accounts.google.com/o/oauth2/auth?foo=1"'),
    "https://accounts.google.com/o/oauth2/auth?foo=1",
  )
})

test("foldModels and resolveModelAndEffort handle both ACP native efforts and suffixed IDs", () => {
  const raw = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
    { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
    { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
    { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  ]
  const { models } = foldModels(raw)
  assert.equal(models.length, 3)

  const neon = models.find((m) => m.id === "gemini-4-neon")
  assert.deepEqual(neon.variants, ["low", "medium", "high", "xhigh"])
  const neonEntry = toMagpieModelEntry(neon)
  assert.equal(neonEntry.capabilities.reasoning, true)
  assert.equal(neonEntry.capabilities.input.image, true)
  assert.equal(neonEntry.capabilities.input.audio, true)

  const opus = models.find((m) => m.id === "claude-opus-5-5")
  assert.deepEqual(opus.variants, ["low", "high"])
  assert.deepEqual(opus.former, ["claude-opus-5-5-low", "claude-opus-5-5-high"])
  const opusEntry = toMagpieModelEntry(opus)
  assert.equal(opusEntry.capabilities.reasoning, true)

  assert.deepEqual(resolveModelAndEffort("gemini-4-neon", raw, {}, "xhigh"), {
    acpModelId: "gemini-4-neon",
    thoughtLevel: "xhigh",
    canonicalModelId: "gemini-4-neon",
  })
  // Closest effort: medium is equidistant from low and high, tie breaks to higher ("high")
  assert.deepEqual(resolveModelAndEffort("claude-opus-5-5", raw, { reasoning_effort: "medium" }, ""), {
    acpModelId: "claude-opus-5-5-high",
    thoughtLevel: "high",
    canonicalModelId: "claude-opus-5-5",
  })
  assert.deepEqual(resolveModelAndEffort("claude-opus-5-5-low", raw, {}, "high"), {
    acpModelId: "claude-opus-5-5-low",
    thoughtLevel: "low",
    canonicalModelId: "claude-opus-5-5",
  })
})

test("parseUsageReport produces Magpie model and pool quota windows", () => {
  const report = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini",
            displayName: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon and Gemini 4 Carbon",
            buckets: [
              {
                bucketId: "5h",
                window: "5h",
                remainingFraction: 0.75,
                resetTime: "2026-12-13T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  }
  const catalog = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "high"] },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "high"] },
    { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  ]
  const parsed = parseUsageReport(report, catalog)
  const pool = parsed.windows.find((w) => w.aside)
  assert.equal(pool.pool, "Gemini")
  assert.equal(pool.name, "5 hours")
  assert.equal(pool.used, 25)
  assert.deepEqual(pool.models, ["gemini-4-carbon", "gemini-4-neon"])

  const modelWin = parsed.windows.find((w) => w.model === "gemini-4-neon")
  assert.equal(modelWin.family, "Gemini")
  assert.equal(modelWin.used, 25)
  assert.equal(parsed.windows.some((w) => w.model === "gemini-pro-orchestrator"), false)
})
