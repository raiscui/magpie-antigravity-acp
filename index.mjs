import fs from "node:fs"
import {
  accountDirFromAuth,
  createAccountDir,
  hasIsolatedStoreFile,
  startAgyLogin,
} from "./src/accounts.mjs"
import {
  foldModels,
  listModelsOverAcp,
  readCachedModels,
  toMagpieModelEntry,
} from "./src/models.mjs"
import { createOpenAiBridge } from "./src/openai-bridge.mjs"
import {
  findAgy,
  getAgyVersion,
  INSTALL_PAGE,
  MIN_AGY_VERSION,
  oldAgyError,
  versionAtLeast,
} from "./src/resolve-agy.mjs"
import { readUsage } from "./src/usage.mjs"

export const PROVIDER_ID = "agy-acp"
export const PROVIDER_NAME = "Antigravity (ACP)"
export const NPM = "@ai-sdk/openai-compatible"

const OPTION_SESSION_CARRY = {
  key: "session_carry",
  label: "Carry ACP sessions across turns",
  labels: { zh: "跨回合接续 ACP 会话" },
  description:
    "Resume the previous Antigravity ACP session on consecutive turns so prompt cache stays warm. Disable to start a fresh session on every request.",
  default: true,
}

const OPTION_USE_G1_CREDITS = {
  key: "use_g1_credits",
  label: "Allow Google AI paid credits",
  labels: { zh: "允许使用 Google AI 付费额度" },
  description:
    "Allow Antigravity to spend Google AI paid credits when subscription quota is exhausted (sets useG1Credits=true).",
  default: false,
}

function readBooleanOption(host, key, fallback) {
  const val = host?.magpie?.option?.(PROVIDER_ID, key)
  return typeof val === "boolean" ? val : fallback
}

function signInWithGoogle() {
  const agy = findAgy()
  if (!agy) {
    return Promise.resolve({
      type: "failed",
      error: `agy CLI not found on this machine. Install Antigravity CLI from ${INSTALL_PAGE}.`,
    })
  }

  return getAgyVersion(agy).then((version) => {
    if (version && !versionAtLeast(version, MIN_AGY_VERSION)) {
      return { type: "failed", error: oldAgyError(version, agy, MIN_AGY_VERSION) }
    }

    let created
    try {
      created = createAccountDir()
    } catch (err) {
      return { type: "failed", error: `Failed to create isolated account directory: ${err.message}` }
    }

    const cleanup = () => {
      try {
        fs.rmSync(created.accountDir, { recursive: true, force: true })
      } catch {}
    }

    return startAgyLogin(agy, created.accountDir).then((login) => {
      if (login.error) {
        cleanup()
        return { type: "failed", error: login.error }
      }

      return {
        url: login.url,
        instructions: "",
        method: "code",
        callback: async (code, opts = {}) => {
          const done = await login.finish(code, { signal: opts.signal })
          if (done.error) {
            cleanup()
            return { type: "failed", error: done.error }
          }
          try {
            await listModelsOverAcp(agy, created.accountDir, { forceRefresh: true })
          } catch (err) {
            cleanup()
            return { type: "failed", error: `agy signed in, but model discovery failed: ${err.message}` }
          }
          return {
            type: "success",
            key: `agy-acp:${created.id}`,
            ...(done.email ? { email: done.email } : {}),
            metadata: { agyAccountId: created.id },
          }
        },
      }
    })
  })
}

export const AgyAcpPlugin = async (host) => {
  const bridge = createOpenAiBridge()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const prev = cfg.provider[PROVIDER_ID] ?? {}
      cfg.provider[PROVIDER_ID] = {
        npm: NPM,
        ...prev,
        name: prev.name || PROVIDER_NAME,
      }
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "oauth",
          label: "Sign in with Google",
          labels: {
            zh: "使用 Google 登录",
            "zh-TW": "使用 Google 登入",
            ja: "Google でサインイン",
          },
          authorize: () => signInWithGoogle(),
        },
      ],
      options: [OPTION_SESSION_CARRY, OPTION_USE_G1_CREDITS],

      usage: async (getAuth, _provider, { signal, usageCmdOnly } = {}) => {
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth
        const accountDir = accountDirFromAuth(auth)
        if (!accountDir || !hasIsolatedStoreFile(accountDir)) {
          return {
            windows: [],
            error: "agy-acp: this account is signed out; sign in again in Magpie.",
            signIn: "expired",
          }
        }
        const agy = findAgy()
        if (!agy) {
          return {
            windows: [],
            error: `agy CLI not found on this machine (${INSTALL_PAGE}).`,
            signIn: "kept",
          }
        }
        const version = await getAgyVersion(agy)
        return readUsage(agy, accountDir, { agyVersion: version, signal, usageCmdOnly })
      },

      loader: async (getAuth) => {
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth
        const accountDir = accountDirFromAuth(auth)
        return {
          baseURL: "agy-acp://local",
          apiKey: "agy-acp",
          fetch: (input, init) =>
            bridge.handle(accountDir, input, init, {
              sessionCarry: readBooleanOption(host, "session_carry", true),
              useG1Credits: readBooleanOption(host, "use_g1_credits", false),
            }),
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      npm: NPM,
      models: async (_given, ctx) => {
        const accountDir = accountDirFromAuth(ctx?.auth)
        const agy = findAgy()
        if (!accountDir || !agy) return {}
        let catalog
        try {
          catalog = await listModelsOverAcp(agy, accountDir, { forceRefresh: ctx?.refresh === true })
        } catch {
          catalog = readCachedModels(accountDir)
        }
        const rawModels = catalog?.models ?? []
        const { models } = foldModels(rawModels)
        const out = {}
        for (const m of models) {
          out[m.id] = toMagpieModelEntry(m, NPM)
        }
        return out
      },
    },
  }
}

export default { id: PROVIDER_ID, server: AgyAcpPlugin }
