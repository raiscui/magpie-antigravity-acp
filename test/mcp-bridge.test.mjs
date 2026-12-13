import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"
import { createMcpToolServer, MCP_SERVER_NAME, normalizeOpenAiTools } from "../src/mcp-bridge.mjs"

test("normalizeOpenAiTools sanitizes Gemini schemas, shortens >64 char names, and rejects non-function tools", () => {
  assert.throws(
    () => normalizeOpenAiTools([{ type: "web_search" }]),
    (err) => err.status === 400 && err.shapeRefused === true,
  )

  const longName = "mcp__plugin_very_long_plugin_name_server_instance__extremely_verbose_operation_tool_name"
  assert.ok(`mcp_${MCP_SERVER_NAME}_${longName}`.length > 64)

  const { tools, shortToOriginal, originalToShort } = normalizeOpenAiTools([
    {
      type: "function",
      function: {
        name: longName,
        description: "Does something useful",
        parameters: {
          type: "object",
          $defs: {
            itemType: { type: ["string", "null"], pattern: "^(?=foo)[a-z]+$" },
          },
          properties: {
            tags: { type: "array" },
            meta: { type: "object" },
            item: { $ref: "#/$defs/itemType" },
            toolSummary: { type: "string" },
          },
          required: ["tags", "toolSummary", "nonexistent"],
        },
      },
    },
  ])

  assert.equal(tools.length, 1)
  const t = tools[0]
  assert.ok(`mcp_${MCP_SERVER_NAME}_${t.name}`.length <= 64)
  assert.equal(shortToOriginal.get(t.name), longName)
  assert.equal(originalToShort.get(longName), t.name)
  assert.ok(t.description.includes(longName))
  assert.deepEqual(t.inputSchema.properties.tags.items, { type: "string" })
  assert.equal(t.inputSchema.properties.meta.additionalProperties, true)
  assert.equal(t.inputSchema.properties.item.pattern, undefined)
  assert.deepEqual(t.inputSchema.required, ["tags"])
})

test("createMcpToolServer enforces bearer auth, serves tools/list, and parks/resolves tools/call", async () => {
  const receivedCalls = []
  const { tools, shortToOriginal } = normalizeOpenAiTools([
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get city weather",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    },
  ])

  const mcp = await createMcpToolServer({
    tools,
    shortToOriginal,
    onToolCall: (call) => receivedCalls.push(call),
  })

  try {
    // Reject unauthorized
    const unauth = await fetch(mcp.url, { method: "POST", body: "{}" })
    assert.equal(unauth.status, 401)

    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${mcp.token}`,
    }

    const initRes = await fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    })
    assert.equal(initRes.status, 200)
    const initJson = await initRes.json()
    assert.equal(initJson.result.serverInfo.name, "magpie-acp-tools")

    const listRes = await fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    })
    const listJson = await listRes.json()
    assert.equal(listJson.result.tools[0].name, "get_weather")

    // Start tools/call (parks open until resolved)
    const callPromise = fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_weather", arguments: { city: "Beijing", toolSummary: "ignored" } },
      }),
    })

    await new Promise((r) => setTimeout(r, 30))
    assert.equal(receivedCalls.length, 1)
    assert.equal(receivedCalls[0].name, "get_weather")
    assert.equal(receivedCalls[0].argumentsJson, '{"city":"Beijing"}')

    mcp.resolveToolCall(receivedCalls[0].callId, '{"tempC":22}')
    const callRes = await callPromise
    const callJson = await callRes.json()
    assert.equal(callJson.result.content[0].text, '{"tempC":22}')
  } finally {
    await mcp.close()
  }
})

test("createMcpToolServer fires onToolCallDisconnect when client aborts parked tools/call", async () => {
  const disconnected = []
  const { tools, shortToOriginal } = normalizeOpenAiTools([
    {
      type: "function",
      function: {
        name: "slow_tool",
        description: "Slow tool",
        parameters: { type: "object", properties: {} },
      },
    },
  ])

  let parkedCallId
  const mcp = await createMcpToolServer({
    tools,
    shortToOriginal,
    onToolCall: (call) => {
      parkedCallId = call.callId
    },
    onToolCallDisconnect: (callId) => {
      disconnected.push(callId)
    },
  })

  try {
    const req = http.request(mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcp.token}`,
      },
    })
    req.on("error", () => {})
    req.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "slow_tool", arguments: {} },
      }),
    )

    await new Promise((r) => setTimeout(r, 40))
    assert.ok(parkedCallId)
    req.destroy()
    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(disconnected, [parkedCallId])
    assert.deepEqual(mcp.pendingCallIds(), [])
  } finally {
    await mcp.close()
  }
})
