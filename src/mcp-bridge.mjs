import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import http from "node:http"
import { BridgeError, shapeRefused } from "./errors.mjs"

export const MCP_SERVER_NAME = "magpie"
export const FUNCTION_NAME_MAX = 64
export const NAME_ROOM = FUNCTION_NAME_MAX - `mcp_${MCP_SERVER_NAME}_`.length

const DEFAULT_PARK_TIMEOUT_MS = 60 * 60 * 1000
const UNSUPPORTED_RE2_RE = /\(\?[=!<]|\\[1-9]/

function plainMap(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function appendHint(node, hint) {
  if (!hint) return
  if (typeof node.description === "string" && node.description.trim()) {
    if (!node.description.includes(hint)) node.description = `${node.description} (${hint})`
  } else {
    node.description = hint
  }
}

function emptyObjectIsOpen(node) {
  const resolved =
    typeof node.type === "string"
      ? node.type
      : Array.isArray(node.type)
        ? node.type.find((t) => t !== "null") || null
        : null
  const implicitObject = node.type === undefined && plainMap(node.properties)
  if (resolved !== "object" && !implicitObject) return false
  if (node.additionalProperties !== undefined) return false
  if (node.unevaluatedProperties !== undefined && node.unevaluatedProperties !== true) return false
  if (plainMap(node.patternProperties) && Object.keys(node.patternProperties).length > 0) return false
  if (node.properties !== undefined && !plainMap(node.properties)) return false
  if (plainMap(node.properties) && Object.keys(node.properties).length > 0) return false
  return true
}

function resolveRef(ref, defs) {
  if (typeof ref !== "string") return null
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref)
  if (!match) return null
  const key = decodeURIComponent(match[1].replace(/~1/g, "/").replace(/~0/g, "~"))
  return plainMap(defs[key]) ? defs[key] : null
}

function expandLocalRefs(schema, rootDefs = {}, seen = new Set()) {
  if (!plainMap(schema)) return schema
  const defs = {
    ...rootDefs,
    ...(plainMap(schema.$defs) ? schema.$defs : {}),
    ...(plainMap(schema.definitions) ? schema.definitions : {}),
  }
  if (typeof schema.$ref === "string") {
    if (!seen.has(schema.$ref)) {
      const target = resolveRef(schema.$ref, defs)
      if (target) {
        const nextSeen = new Set(seen)
        nextSeen.add(schema.$ref)
        const { $ref: _r, ...rest } = schema
        return expandLocalRefs({ ...target, ...rest }, defs, nextSeen)
      }
    }
    const { $ref: _r, ...rest } = schema
    return expandLocalRefs(rest, defs, seen)
  }

  const out = { ...schema }
  delete out.$schema
  delete out.$id
  delete out.$defs
  delete out.definitions

  if (plainMap(out.properties)) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([k, v]) => [k, expandLocalRefs(v, defs, seen)]),
    )
  }
  if (plainMap(out.patternProperties)) {
    out.patternProperties = Object.fromEntries(
      Object.entries(out.patternProperties).map(([k, v]) => [k, expandLocalRefs(v, defs, seen)]),
    )
  }
  if (plainMap(out.additionalProperties)) {
    out.additionalProperties = expandLocalRefs(out.additionalProperties, defs, seen)
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.map((item) => expandLocalRefs(item, defs, seen))
  } else if (plainMap(out.items)) {
    out.items = expandLocalRefs(out.items, defs, seen)
  }
  for (const k of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (Array.isArray(out[k])) out[k] = out[k].map((item) => expandLocalRefs(item, defs, seen))
  }
  if (plainMap(out.not)) out.not = expandLocalRefs(out.not, defs, seen)
  return out
}

export function sanitizeInputSchema(schema) {
  if (!plainMap(schema)) return schema
  const out = { ...schema }

  if (Array.isArray(out.type)) {
    const types = out.type.filter((t) => typeof t === "string")
    const nullable = types.includes("null")
    const nonNull = types.filter((t) => t !== "null")
    if (nonNull.length > 1) {
      let chosen = nonNull[0]
      if (nonNull.includes("array") && out.items !== undefined) chosen = "array"
      else if (
        nonNull.includes("object") &&
        (out.properties !== undefined || out.additionalProperties !== undefined)
      ) {
        chosen = "object"
      }
      out.type = nullable ? [chosen, "null"] : chosen
      appendHint(out, `Accepts types: ${types.join(" | ")}`)
    } else if (nonNull.length === 1) {
      out.type = nullable ? [nonNull[0], "null"] : nonNull[0]
    }
  }

  const resolvedType =
    typeof out.type === "string"
      ? out.type
      : Array.isArray(out.type)
        ? out.type.find((t) => t !== "null") || null
        : null

  if (resolvedType && resolvedType !== "array") {
    delete out.items
    delete out.prefixItems
    delete out.minItems
    delete out.maxItems
    delete out.uniqueItems
    delete out.contains
  }
  if (resolvedType && resolvedType !== "object") {
    delete out.properties
    delete out.patternProperties
    delete out.required
    delete out.minProperties
    delete out.maxProperties
    delete out.dependentRequired
  }

  if (Array.isArray(out.enum)) {
    const invalid =
      out.enum.length === 0 ||
      (resolvedType && resolvedType !== "string") ||
      out.enum.some((item) => typeof item !== "string" || item.length === 0)
    if (invalid) {
      if (out.enum.length) {
        appendHint(out, `Allowed values: ${out.enum.map((i) => JSON.stringify(i)).join(", ")}`)
      }
      delete out.enum
    }
  }

  if (
    out.const !== undefined &&
    (typeof out.const !== "string" ||
      out.const.length === 0 ||
      (resolvedType && resolvedType !== "string"))
  ) {
    appendHint(out, `Must equal: ${JSON.stringify(out.const)}`)
    delete out.const
  }

  if (typeof out.pattern === "string" && UNSUPPORTED_RE2_RE.test(out.pattern)) {
    appendHint(out, `Pattern: ${out.pattern}`)
    delete out.pattern
  }

  if (plainMap(out.properties)) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([k, v]) => [k, sanitizeInputSchema(v)]),
    )
    if (Array.isArray(out.required)) {
      const filtered = out.required.filter(
        (k) => typeof k === "string" && Object.hasOwn(out.properties, k),
      )
      if (filtered.length) out.required = filtered
      else delete out.required
    }
  }

  if (plainMap(out.patternProperties)) {
    const kept = {}
    for (const [pat, val] of Object.entries(out.patternProperties)) {
      if (!UNSUPPORTED_RE2_RE.test(pat)) kept[pat] = sanitizeInputSchema(val)
    }
    if (Object.keys(kept).length) out.patternProperties = kept
    else delete out.patternProperties
  }

  if (plainMap(out.additionalProperties)) {
    out.additionalProperties = sanitizeInputSchema(out.additionalProperties)
  }

  if (Array.isArray(out.items)) {
    out.items = out.items.map((item) => sanitizeInputSchema(item))
  } else if (plainMap(out.items)) {
    out.items = sanitizeInputSchema(out.items)
  } else if (resolvedType === "array" && out.items === undefined) {
    out.items = { type: "string" }
  }

  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (Array.isArray(out[key])) out[key] = out[key].map((item) => sanitizeInputSchema(item))
  }
  if (plainMap(out.not)) out.not = sanitizeInputSchema(out.not)

  if (emptyObjectIsOpen(out)) out.additionalProperties = true
  return out
}

export function shortToolName(name, room = NAME_ROOM, taken = new Set()) {
  if (name.length <= room) return name
  const hash = createHash("sha256").update(name).digest("hex")
  for (let n = 8; n <= 32; n += 4) {
    const left = room - n - 2
    const head = Math.floor(left / 3)
    const short = `${name.slice(0, head)}_${hash.slice(0, n)}_${name.slice(name.length - (left - head))}`
    if (!taken.has(short)) return short
  }
  throw new Error(`Unable to shorten tool name: ${name}`)
}

export function normalizeOpenAiTools(rawTools, toolChoice, serverName = MCP_SERVER_NAME) {
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    return { tools: [], shortToOriginal: new Map(), originalToShort: new Map() }
  }
  if (toolChoice === "none" || toolChoice?.type === "none") {
    return { tools: [], shortToOriginal: new Map(), originalToShort: new Map() }
  }
  const selected =
    toolChoice?.type === "function" ? toolChoice.function?.name ?? toolChoice.name : null

  const seen = new Set()
  const parsed = []
  for (const entry of rawTools) {
    if (entry?.type && entry.type !== "function") {
      throw shapeRefused(`agy-acp supports function tools only; received a ${entry.type} tool`)
    }
    const fn = entry?.function ?? entry
    const name = fn?.name
    if (typeof name !== "string" || !/^[A-Za-z0-9_.:-]+$/.test(name)) {
      throw new BridgeError(
        `Invalid tool name${typeof name === "string" ? `: ${JSON.stringify(name.slice(0, 80))}` : ""}`,
        { status: 400, kind: "invalid_request" },
      )
    }
    if (seen.has(name)) {
      throw new BridgeError(`Duplicate tool declaration: ${name}`, {
        status: 400,
        kind: "invalid_request",
      })
    }
    seen.add(name)
    if (selected && name !== selected) continue

    const rawSchema = fn.parameters ?? { type: "object", properties: {} }
    if (!plainMap(rawSchema)) {
      throw new BridgeError(`Tool ${name} has a non-object schema`, {
        status: 400,
        kind: "invalid_request",
      })
    }
    const inputSchema = sanitizeInputSchema(expandLocalRefs(rawSchema))
    if (Array.isArray(inputSchema.required)) {
      inputSchema.required = inputSchema.required.filter((k) => k !== "toolSummary")
    }
    if (inputSchema.type === undefined) inputSchema.type = "object"
    parsed.push({
      originalName: name,
      description: typeof fn.description === "string" ? fn.description : "",
      inputSchema,
    })
  }

  if (selected && parsed.length === 0) {
    throw new BridgeError(`tool_choice names ${selected}, which is not declared in tools`, {
      status: 400,
      kind: "invalid_request",
    })
  }

  const room = FUNCTION_NAME_MAX - `mcp_${serverName}_`.length
  const taken = new Set(parsed.map((t) => t.originalName).filter((n) => n.length <= room))
  const shortToOriginal = new Map()
  const originalToShort = new Map()
  const tools = parsed.map((t) => {
    let mcpName = t.originalName
    let description = t.description
    if (mcpName.length > room) {
      mcpName = shortToolName(t.originalName, room, taken)
      taken.add(mcpName)
      const note = `The conversation calls this tool ${t.originalName}.`
      description = description.startsWith(note)
        ? description
        : description
          ? `${note} ${description}`
          : note
    }
    shortToOriginal.set(mcpName, t.originalName)
    originalToShort.set(t.originalName, mcpName)
    return {
      name: mcpName,
      description,
      inputSchema: t.inputSchema,
    }
  })

  return { tools, shortToOriginal, originalToShort }
}

function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false
  const left = Buffer.from(a, "utf8")
  const right = Buffer.from(b, "utf8")
  return left.length === right.length && timingSafeEqual(left, right)
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let len = 0
    req.on("data", (chunk) => {
      len += chunk.length
      if (len > maxBytes) {
        req.destroy()
        reject(new Error("Request body too large"))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      } catch (err) {
        reject(err)
      }
    })
    req.on("error", reject)
  })
}

/**
 * Embedded loopback Streamable HTTP MCP server exposing OpenAI `tools` to `agy acp`.
 * `tools/call` requests stay parked open until `resolveToolCall(callId, text, isError)`
 * or timeout/close.
 */
export async function createMcpToolServer({
  serverName = MCP_SERVER_NAME,
  tools = [],
  shortToOriginal = new Map(),
  onToolCall,
  onToolCallDisconnect,
  parkTimeoutMs = DEFAULT_PARK_TIMEOUT_MS,
} = {}) {
  const token = randomBytes(32).toString("hex")
  const sessionId = randomBytes(16).toString("hex")
  const parked = new Map()
  let callSeq = 0
  let closed = false

  function resolveToolCall(callId, text, isError = false) {
    const entry = parked.get(callId)
    if (!entry) return false
    parked.delete(callId)
    clearTimeout(entry.timer)
    entry.resolve({
      content: [{ type: "text", text: typeof text === "string" ? text : JSON.stringify(text ?? "") }],
      ...(isError ? { isError: true } : {}),
    })
    return true
  }

  function rejectAll(reason = "Tool server closed") {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    for (const [id, entry] of parked.entries()) {
      parked.delete(id)
      clearTimeout(entry.timer)
      entry.reject(err)
    }
  }

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization
    if (!constantTimeEquals(auth, `Bearer ${token}`)) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "Unauthorized" }))
      return
    }

    const pathname = (req.url || "/").split("?")[0]
    if (pathname !== "/mcp") {
      res.writeHead(404)
      res.end()
      return
    }

    if (req.method === "GET") {
      res.writeHead(405, { allow: "POST, DELETE" })
      res.end()
      return
    }

    if (req.method === "DELETE") {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST, GET, DELETE" })
      res.end()
      return
    }

    let msg
    try {
      msg = await readJsonBody(req)
    } catch {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
      return
    }

    const sendJson = (status, body) => {
      if (res.writableEnded) return
      res.writeHead(status, {
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      })
      res.end(JSON.stringify(body))
    }

    const handleOne = async (rpc) => {
      if (!rpc || typeof rpc !== "object") {
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }
      }
      const { id, method, params } = rpc
      if (id === undefined || id === null) {
        return null
      }
      if (method === "server/discover") {
        return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }
      }
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "magpie-acp-tools", version: "0.1.0" },
          },
        }
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} }
      }
      if (method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools } }
      }
      if (method === "tools/call") {
        if (closed) {
          return { jsonrpc: "2.0", id, error: { code: -32000, message: "Server closed" } }
        }
        const rawName = params?.name
        const originalName = shortToOriginal.get(rawName) || rawName
        const rawArgs = plainMap(params?.arguments) ? params.arguments : {}
        const cleanArgs = { ...rawArgs }
        delete cleanArgs.toolSummary
        const callId = `call_${++callSeq}_${randomBytes(4).toString("hex")}`
        const argumentsJson = JSON.stringify(cleanArgs)

        try {
          const result = await new Promise((resolve, reject) => {
            const timer =
              parkTimeoutMs > 0
                ? setTimeout(() => {
                    parked.delete(callId)
                    reject(new Error(`Tool call ${originalName} (${callId}) timed out`))
                  }, parkTimeoutMs)
                : null
            timer?.unref?.()

            const onResClose = () => {
              if (!res.writableEnded && parked.has(callId)) {
                parked.delete(callId)
                clearTimeout(timer)
                reject(new Error(`MCP HTTP client disconnected during ${originalName}`))
                onToolCallDisconnect?.(callId)
              }
            }
            res.on("close", onResClose)

            parked.set(callId, {
              resolve: (val) => {
                res.off("close", onResClose)
                resolve(val)
              },
              reject: (err) => {
                res.off("close", onResClose)
                reject(err)
              },
              timer,
            })

            try {
              onToolCall?.({
                callId,
                name: originalName,
                mcpName: rawName,
                argumentsJson,
                rawArguments: cleanArgs,
              })
            } catch (err) {
              parked.delete(callId)
              clearTimeout(timer)
              res.off("close", onResClose)
              reject(err)
            }
          })
          return { jsonrpc: "2.0", id, result }
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Tool call failed: ${err?.message || err}` }],
              isError: true,
            },
          }
        }
      }

      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }
    }

    if (Array.isArray(msg)) {
      const replies = (await Promise.all(msg.map(handleOne))).filter(Boolean)
      if (replies.length === 0) {
        res.writeHead(202, { "mcp-session-id": sessionId })
        res.end()
      } else {
        sendJson(200, replies)
      }
      return
    }

    const reply = await handleOne(msg)
    if (reply === null) {
      res.writeHead(202, { "mcp-session-id": sessionId })
      res.end()
      return
    }
    sendJson(200, reply)
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const addr = server.address()
  const url = `http://127.0.0.1:${addr.port}/mcp`

  return {
    url,
    token,
    serverName,
    allowedToolPattern: `mcp_${serverName}_*`,
    mcpServerEntry: {
      name: serverName,
      type: "http",
      url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    },
    pendingCallIds: () => [...parked.keys()],
    resolveToolCall,
    rejectAll,
    close: async () => {
      if (closed) return
      closed = true
      rejectAll("MCP tool server closing")
      await new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    },
  }
}
