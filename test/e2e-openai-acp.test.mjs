import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import pluginDefault, { AgyAcpPlugin, PROVIDER_ID } from "../index.mjs"
import { appDataDirOf, createAccountDir } from "../src/accounts.mjs"
import { writeCachedModels } from "../src/models.mjs"
import { createOpenAiBridge } from "../src/openai-bridge.mjs"

function createFakeAgyScript(dir) {
  const scriptPath = path.join(dir, "fake-agy")
  const code = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('agy 1.5.30\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (args[i] === '--output-format' && args[i + 1]) { i++; continue; }
    process.stderr.write('Usage: agy usage [flags]\\n');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini',
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon',
          buckets: [{ bucketId: '5h', window: '5h', remainingFraction: 0.8, resetTime: '2026-12-13T00:00:00Z' }]
        }]
      }
    }
  }));
  process.exit(0);
}

const logIdx = args.indexOf('--log-file');
const logFile = logIdx !== -1 ? args[logIdx + 1] : null;
const geminiIdx = args.indexOf('--gemini-dir');
const geminiDir = geminiIdx !== -1 ? args[geminiIdx + 1] : null;
const convFile = geminiDir ? path.join(geminiDir, 'antigravity-cli', 'fake-sessions.json') : null;

function readSessions() {
  try { return JSON.parse(fs.readFileSync(convFile, 'utf8')); } catch { return {}; }
}
function writeSessions(map) {
  if (!convFile) return;
  fs.mkdirSync(path.dirname(convFile), { recursive: true });
  fs.writeFileSync(convFile, JSON.stringify(map));
}

let currentModel = 'gemini-4-neon';
let currentThought = 'high';
let sessionCounter = 0;
let permSeq = 9000;
const pendingClientReqs = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function askPermission(params) {
  const id = ++permSeq;
  return new Promise((resolve) => {
    pendingClientReqs.set(id, resolve);
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;

  if (id !== undefined && method === undefined && pendingClientReqs.has(id)) {
    const resolve = pendingClientReqs.get(id);
    pendingClientReqs.delete(id);
    resolve(msg.result);
    return;
  }

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true },
          sessionCapabilities: { resume: {}, close: {}, load: {} },
          mcpCapabilities: { http: true },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
      },
    });
    return;
  }

  if (method === 'session/new') {
    const sid = 'sess_' + (++sessionCounter) + '_' + Date.now();
    const map = readSessions();
    map[sid] = { mcpServers: params.mcpServers || [], prompts: [], eager: params._meta?.antigravity?.eagerMcpServers || [] };
    writeSessions(map);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: currentModel,
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            type: 'select',
            currentValue: currentThought,
            options: currentModel === 'gemini-4-neon'
              ? [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }]
              : [{ value: 'low' }, { value: 'high' }],
          },
        ],
      },
    });
    return;
  }

  if (method === 'session/resume') {
    const map = readSessions();
    let entry = map[params.sessionId];
    if (!entry && geminiDir && fs.existsSync(path.join(geminiDir, 'antigravity-cli', 'conversations', params.sessionId + '.db'))) {
      entry = { mcpServers: params.mcpServers || [], prompts: [], seeded: true };
      map[params.sessionId] = entry;
    }
    if (!entry) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
      return;
    }
    entry.resumed = (entry.resumed || 0) + 1;
    if (params.mcpServers) entry.mcpServers = params.mcpServers;
    writeSessions(map);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: params.sessionId,
        configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
          { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: currentThought, options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
        ],
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    if (params.configId === 'model') currentModel = params.value;
    if (params.configId === 'thought_level') currentThought = params.value;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
          { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: currentThought, options: currentModel === 'gemini-4-neon' ? [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] : [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }

  if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const map = readSessions();
    const entry = map[params.sessionId] || { mcpServers: [], prompts: [] };
    entry.prompts.push(params.prompt);
    writeSessions(map);

    const textBlock = (params.prompt || []).find((b) => b.type === 'text')?.text || '';
    const imageBlock = (params.prompt || []).find((b) => b.type === 'image');

    if (textBlock.includes('TRIGGER_QUOTA_WARN')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ You have exhausted your quota. Resets in 1h.\\n' } },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (textBlock.includes('TRIGGER_VERIFY_WARN')) {
      if (logFile) {
        fs.writeFileSync(logFile, 'E1212 10:00:00.000 1 errorreport.go:1] VALIDATION_REQUIRED {"url":"https://accounts.google.com/v3/signin/continue?plt=xyz&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini"}\\n');
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Verification Required\\n' } },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (textBlock.includes('TRIGGER_TOOL_CALL') && entry.mcpServers && entry.mcpServers.length > 0) {
      const nativePerm = await askPermission({
        sessionId: params.sessionId,
        toolCall: { name: 'read_file', title: 'read_file' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      });
      if (nativePerm?.outcome?.outcome !== 'cancelled') {
        throw new Error('Expected native read_file permission to be cancelled, got ' + JSON.stringify(nativePerm));
      }
      const mcpPerm = await askPermission({
        sessionId: params.sessionId,
        toolCall: { title: 'mcp(magpie/get_weather)' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      });
      if (mcpPerm?.outcome?.outcome !== 'selected' || mcpPerm?.outcome?.optionId !== 'allow_once') {
        throw new Error('Expected MCP permission to be allowed, got ' + JSON.stringify(mcpPerm));
      }

      const mcp = entry.mcpServers[0];
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;

      // Perform real MCP tools/list then tools/call over loopback HTTP!
      const listResp = await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      });
      const listData = await listResp.json();
      const firstTool = listData.result.tools[0].name;

      const callResp = await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: { name: firstTool, arguments: { city: 'Shanghai' } },
        }),
      });
      const callData = await callResp.json();
      const toolOutput = callData.result.content[0].text;

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Got tool result.' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tool said: ' + toolOutput } },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 8, thoughtTokens: 4 } },
      });
      return;
    }

    if (textBlock.includes('TRIGGER_SLOW_REPLY')) {
      await new Promise((r) => setTimeout(r, 120));
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking at ' + currentThought } },
      },
    });
    const replyText = 'Model=' + currentModel + ';Effort=' + currentThought + ';Resumed=' + (entry.resumed || 0) + (imageBlock ? ';Image=' + imageBlock.mimeType : '') + ';Prompt=' + textBlock;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 3, cachedReadTokens: 2 } },
    });
  }
});

rl.on('close', () => process.exit(0));
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 })
  return scriptPath
}

test("E2E OpenAI <-> ACP bridge: streaming, efforts, multimodal, tool parking, session carry, and error classification", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-e2e-"))
  const origState = process.env.AGY_ACP_STATE_DIR
  process.env.AGY_ACP_STATE_DIR = tmp
  const fakeAgy = createFakeAgyScript(tmp)

  const { accountDir } = createAccountDir({ env: { AGY_ACP_STATE_DIR: tmp } })
  fs.writeFileSync(path.join(appDataDirOf(accountDir), "oauth_creds.json"), '{"ok":true}', { mode: 0o600 })
  writeCachedModels(accountDir, {
    updatedAt: Date.now(),
    models: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "high"], defaultEffort: "high" },
    ],
  })

  const bridge = createOpenAiBridge({ agyPath: fakeAgy, env: { ...process.env, AGY_ACP_STATE_DIR: tmp } })

  try {
    // 1. Streaming SSE with X-Magpie-Effort and multimodal image
    const res1 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-magpie-effort": "xhigh" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Hello stream" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            ],
          },
        ],
      }),
    })
    assert.equal(res1.status, 200)
    const sseText = await res1.text()
    assert.ok(sseText.includes('"reasoning_content":"Thinking at xhigh"'))
    assert.ok(sseText.includes("Model=gemini-4-neon;Effort=xhigh;Resumed=0;Image=image/png;Prompt=User:\\nHello stream"))
    assert.ok(sseText.includes('"cached_tokens":2'))
    assert.ok(sseText.includes("data: [DONE]"))

    // 2. Unsupported attachment yields 400 with X-Magpie-Shape-Refused: 1
    const resRefused = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
    })
    assert.equal(resRefused.status, 400)
    assert.equal(resRefused.headers.get("x-magpie-shape-refused"), "1")

    // 3. Full 2-turn parked tool call + continuation
    const toolsDef = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Weather lookup",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ]
    const req1Msgs = [{ role: "user", content: "TRIGGER_TOOL_CALL check weather" }]
    const toolTurn1 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: req1Msgs, tools: toolsDef }),
    })
    assert.equal(toolTurn1.status, 200)
    const json1 = await toolTurn1.json()
    assert.equal(json1.choices[0].finish_reason, "tool_calls")
    const tc = json1.choices[0].message.tool_calls[0]
    assert.equal(tc.function.name, "get_weather")
    assert.equal(tc.function.arguments, '{"city":"Shanghai"}')
    assert.equal(bridge._parkedCount(), 1)

    const toolTurn2 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        tools: toolsDef,
        messages: [
          ...req1Msgs,
          json1.choices[0].message,
          { role: "tool", tool_call_id: tc.id, content: "Sunny 25C" },
        ],
      }),
    })
    assert.equal(toolTurn2.status, 200)
    const json2 = await toolTurn2.json()
    assert.equal(json2.choices[0].finish_reason, "stop")
    assert.equal(json2.choices[0].message.content, "Tool said: Sunny 25C")
    assert.equal(json2.choices[0].message.reasoning_content, "Got tool result.")
    assert.equal(bridge._parkedCount(), 0)

    // 4. Multi-turn session carry-over (Turn 1 -> Turn 2 resumes via session/resume with only delta prompt)
    // Also verify OpenAI system messages are passed in session/prompt and native agy system files are absent.
    const carryTurn1 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-carbon",
        messages: [
          { role: "system", content: "Be concise" },
          { role: "user", content: "First message" },
        ],
      }),
    })
    const c1 = await carryTurn1.json()
    assert.ok(c1.choices[0].message.content.includes("Resumed=0"))
    assert.ok(c1.choices[0].message.content.includes("System:\nBe concise"))
    const wsDir = path.join(accountDir, "workspace")
    assert.equal(fs.existsSync(path.join(wsDir, ".agents", "hooks.json")), true)
    assert.equal(fs.existsSync(path.join(wsDir, "AGENTS.md")), false)
    assert.equal(fs.existsSync(path.join(wsDir, ".agents", "skills.json")), false)

    const carryTurn2 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-carbon",
        messages: [
          { role: "system", content: "Be concise" },
          { role: "user", content: "First message" },
          { role: "assistant", content: c1.choices[0].message.content },
          { role: "user", content: "Followup delta" },
        ],
      }),
    })
    const c2 = await carryTurn2.json()
    assert.ok(c2.choices[0].message.content.includes("Resumed=1"))
    assert.ok(c2.choices[0].message.content.endsWith("Prompt=Followup delta"))

    // Changing OpenAI system prompt invalidates session carry-over
    const carryTurn3 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-carbon",
        messages: [
          { role: "system", content: "Be verbose" },
          { role: "user", content: "First message" },
          { role: "assistant", content: c1.choices[0].message.content },
          { role: "user", content: "Followup delta" },
        ],
      }),
    })
    const c3 = await carryTurn3.json()
    assert.ok(c3.choices[0].message.content.includes("Resumed=0"))
    assert.ok(c3.choices[0].message.content.includes("System:\nBe verbose"))

    // 5. >180 KB system prompt triggers SQLite seeding + session/resume without truncating user prompt
    const hugeSystem = ("# Large Skill Context\n这里是一大段 ADE 技能上下文。\n").repeat(6000)
    const hugeRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [
          { role: "system", content: hugeSystem },
          { role: "user", content: "你好" },
        ],
      }),
    })
    assert.equal(hugeRes.status, 200)
    const hugeJson = await hugeRes.json()
    assert.ok(hugeJson.choices[0].message.content.includes("Resumed=1"))
    assert.ok(hugeJson.choices[0].message.content.endsWith("Prompt=User:\n你好"))

    // 6. Terminal warning chunks convert to classified HTTP errors
    const quotaRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_QUOTA_WARN" }] }),
    })
    assert.equal(quotaRes.status, 429)
    assert.ok(Number(quotaRes.headers.get("retry-after")) > 0)

    const verifyRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_VERIFY_WARN" }] }),
    })
    assert.equal(verifyRes.status, 403)
    const verifyBody = await verifyRes.json()
    assert.ok(verifyBody.error.verification_url.startsWith("https://accounts.google.com/v3/signin/continue?"))
  } finally {
    await bridge.closeAll()
    if (origState === undefined) delete process.env.AGY_ACP_STATE_DIR
    else process.env.AGY_ACP_STATE_DIR = origState
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("SSE keepalive opens stream during slow compaction & parked timeout evicts agy cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-keepalive-"))
  const origState = process.env.AGY_ACP_STATE_DIR
  process.env.AGY_ACP_STATE_DIR = tmp
  const fakeAgy = createFakeAgyScript(tmp)

  const { accountDir } = createAccountDir({ env: { AGY_ACP_STATE_DIR: tmp } })
  fs.writeFileSync(path.join(appDataDirOf(accountDir), "oauth_creds.json"), '{"ok":true}', { mode: 0o600 })
  writeCachedModels(accountDir, {
    updatedAt: Date.now(),
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high"], defaultEffort: "high" }],
  })

  const bridge = createOpenAiBridge({
    agyPath: fakeAgy,
    env: { ...process.env, AGY_ACP_STATE_DIR: tmp },
    parkTimeoutMs: 120,
    streamStartKeepaliveMs: 30,
    keepaliveIntervalMs: 30,
  })

  try {
    // 1. Slow silent turn emits : keepalive before first chunk
    const slowRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "TRIGGER_SLOW_REPLY" }],
      }),
    })
    assert.equal(slowRes.status, 200)
    const slowText = await slowRes.text()
    assert.ok(slowText.includes(": keepalive"))
    assert.ok(slowText.includes("data: [DONE]"))

    // 2. Parked tool call expires and cleans up agy without re-invoking
    const toolsDef = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Weather lookup",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ]
    const parkRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "TRIGGER_TOOL_CALL park timeout" }],
        tools: toolsDef,
      }),
    })
    assert.equal(parkRes.status, 200)
    const parkJson = await parkRes.json()
    assert.equal(parkJson.choices[0].finish_reason, "tool_calls")
    assert.equal(bridge._parkedCount(), 1)

    await new Promise((r) => setTimeout(r, 220))
    assert.equal(bridge._parkedCount(), 0)
  } finally {
    await bridge.closeAll()
    if (origState === undefined) delete process.env.AGY_ACP_STATE_DIR
    else process.env.AGY_ACP_STATE_DIR = origState
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("Magpie plugin contract: AgyAcpPlugin exports config, auth, usage, loader, and provider.models", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-contract-"))
  const origState = process.env.AGY_ACP_STATE_DIR
  const origAgy = process.env.AGY_PATH
  process.env.AGY_ACP_STATE_DIR = tmp
  process.env.AGY_PATH = createFakeAgyScript(tmp)

  try {
    assert.equal(pluginDefault.id, PROVIDER_ID)
    const hooks = await AgyAcpPlugin({
      magpie: { option: (_p, key) => (key === "session_carry" ? true : false) },
    })

    const cfg = {}
    await hooks.config(cfg)
    assert.equal(cfg.provider[PROVIDER_ID].name, "Antigravity (ACP)")
    assert.equal(cfg.provider[PROVIDER_ID].npm, "@ai-sdk/openai-compatible")
    assert.equal(hooks.auth.provider, PROVIDER_ID)
    assert.equal(hooks.auth.methods.length, 1)
    assert.deepEqual(
      hooks.auth.options.map((o) => o.key),
      ["session_carry", "use_g1_credits"],
    )

    const { id, accountDir } = createAccountDir({ env: { AGY_ACP_STATE_DIR: tmp } })
    fs.writeFileSync(path.join(appDataDirOf(accountDir), "oauth_creds.json"), '{"ok":true}', { mode: 0o600 })
    const authObj = { type: "oauth", key: `agy-acp:${id}`, metadata: { agyAccountId: id } }

    const models = await hooks.provider.models({}, { auth: authObj, refresh: true })
    assert.ok(models["gemini-4-neon"])
    assert.equal(models["gemini-4-neon"].capabilities.reasoning, true)

    const usage = await hooks.auth.usage(() => authObj)
    assert.ok(Array.isArray(usage.windows))
    assert.equal(usage.signIn, "kept")
    assert.equal(usage.plan, "Google AI Pro")
    assert.equal(usage.windows.find((w) => w.aside).used, 20)

    const loaded = await hooks.auth.loader(() => authObj)
    assert.equal(loaded.baseURL, "agy-acp://local")
    assert.equal(typeof loaded.fetch, "function")
  } finally {
    if (origState === undefined) delete process.env.AGY_ACP_STATE_DIR
    else process.env.AGY_ACP_STATE_DIR = origState
    if (origAgy === undefined) delete process.env.AGY_PATH
    else process.env.AGY_PATH = origAgy
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
