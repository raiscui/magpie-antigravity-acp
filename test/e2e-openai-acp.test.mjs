import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import pluginDefault, { AgyAcpPlugin, PROVIDER_ID } from "../index.mjs"
import { appDataDirOf, createAccountDir } from "../src/accounts.mjs"
import { writeCachedModels } from "../src/models.mjs"
import {
  buildUsageObject,
  createOpenAiBridge,
  estimatePromptTokens,
  extractUsageFromUpdate,
} from "../src/openai-bridge.mjs"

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

    if (textBlock.includes('TRIGGER_TOOL_CALL_WITH_USAGE') && entry.mcpServers && entry.mcpServers.length > 0) {
      const mcp = entry.mcpServers[0];
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;

      // 0. Initial zero usage notification right after session/new
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 } },
      });

      const mcpPerm1 = await askPermission({
        sessionId: params.sessionId,
        toolCall: { title: 'mcp(magpie/get_weather)' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      if (mcpPerm1?.outcome?.outcome !== 'selected') throw new Error('Expected MCP permission');

      const listResp = await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      });
      const listData = await listResp.json();
      const firstTool = listData.result.tools[0].name;

      // Step 1 usage_update arrives just before MCP tools/call #1
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12079,
            size: 1048576,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 10915,
                  outputTokens: 1164,
                  cachedReadTokens: 0,
                  cachedWriteTokens: 0,
                  thoughtTokens: 1053,
                  totalTokens: 12079,
                },
              },
            },
          },
        },
      });

      const callResp1 = await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: { name: firstTool, arguments: { city: 'Shanghai' } },
        }),
      });
      const callData1 = await callResp1.json();

      // Step 2 cumulative turnUsage arrives just before MCP tools/call #2
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12372,
            size: 1048576,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 14352,
                  outputTokens: 1399,
                  cachedReadTokens: 8700,
                  cachedWriteTokens: 0,
                  thoughtTokens: 1255,
                  totalTokens: 24451,
                },
              },
            },
          },
        },
      });

      const callResp2 = await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 102,
          method: 'tools/call',
          params: { name: firstTool, arguments: { city: 'Beijing' } },
        }),
      });
      const callData2 = await callResp2.json();

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: callData1.result.content[0].text + '+' + callData2.result.content[0].text } },
        },
      });

      const finalCumUsage = {
        inputTokens: 16666,
        outputTokens: 1479,
        cachedReadTokens: 18788,
        cachedWriteTokens: 0,
        thoughtTokens: 1302,
        totalTokens: 36933,
      };
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12482,
            size: 1048576,
            _meta: { antigravity: { turnUsage: finalCumUsage } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: finalCumUsage },
      });
      return;
    }

    if (textBlock.includes('TRIGGER_TOOL_CALL_USED_ONLY') && entry.mcpServers && entry.mcpServers.length > 0) {
      const mcp = entry.mcpServers[0];
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await askPermission({
        sessionId: params.sessionId,
        toolCall: { title: 'mcp(magpie/get_weather)' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      const listResp = await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      });
      const listData = await listResp.json();
      const firstTool = listData.result.tools[0].name;

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 42000, size: 1048576 },
        },
      });
      await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: { name: firstTool, arguments: { city: 'Shenzhen' } },
        }),
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done used-only' } },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 43000, outputTokens: 50, thoughtTokens: 10 } },
      });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_DELTA_END_TURN')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12079,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, outputTokens: 1164, cachedReadTokens: 0, thoughtTokens: 1053, totalTokens: 12079 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } } },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10915, outputTokens: 1170, cachedReadTokens: 0, thoughtTokens: 1053, totalTokens: 12085 } },
      });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_1A_SSE_TAIL')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 19668,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, cachedReadTokens: 8700, outputTokens: 1053, thoughtTokens: 1053, totalTokens: 20668 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10915, cachedReadTokens: 8700, outputTokens: 1164, thoughtTokens: 1053, totalTokens: 20779 } },
      });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_1TOK_END_TURN')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12079,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, outputTokens: 1164, cachedReadTokens: 0, thoughtTokens: 1053, totalTokens: 12079 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } } },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10916, outputTokens: 1170, cachedReadTokens: 0, thoughtTokens: 1053, totalTokens: 12086 } },
      });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_TOOL_TWO_UPDATES') && entry.mcpServers && entry.mcpServers.length > 0) {
      const mcp = entry.mcpServers[0];
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await askPermission({
        sessionId: params.sessionId,
        toolCall: { title: 'mcp(magpie/get_weather)' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      const listData = await (await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      })).json();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 20668,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, cachedReadTokens: 8700, outputTokens: 1053, thoughtTokens: 1053, totalTokens: 20668 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 20779,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, cachedReadTokens: 8700, outputTokens: 1164, thoughtTokens: 1053, totalTokens: 20779 } } },
          },
        },
      });
      await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: listData.result.tools[0].name, arguments: { city: 'SH' } } }),
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_TWO_INTERNAL_STEPS')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12079,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, cachedReadTokens: 0, outputTokens: 1164, thoughtTokens: 1053, totalTokens: 12079 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12372,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 14352, cachedReadTokens: 8700, outputTokens: 1399, thoughtTokens: 1255, totalTokens: 24451 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_TRAILING_USED')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12079,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, outputTokens: 1164, cachedReadTokens: 8000, thoughtTokens: 1053, totalTokens: 12079 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 12079, size: 1048576 } },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_MISSING_CACHE') && entry.mcpServers && entry.mcpServers.length > 0) {
      const mcp = entry.mcpServers[0];
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await askPermission({
        sessionId: params.sessionId,
        toolCall: { title: 'mcp(magpie/get_weather)' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      const listData = await (await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      })).json();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12079,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 10915, outputTokens: 1164, cachedReadTokens: 0, thoughtTokens: 1053, totalTokens: 12079 } } },
          },
        },
      });
      await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: listData.result.tools[0].name, arguments: { city: 'SH' } } }),
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12372,
            size: 1048576,
            _meta: { antigravity: { turnUsage: { inputTokens: 14352, outputTokens: 1399, cachedReadTokens: 8700, thoughtTokens: 1255, totalTokens: 24451 } } },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 14352, outputTokens: 1399, thoughtTokens: 1255 } },
      });
      return;
    }

    if (textBlock.includes('TRIGGER_INTERROGATE_USED_ONLY_END')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 42000, size: 1048576 } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is a 20-token detailed reply from the model.' } } },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (textBlock.includes('TRIGGER_PARKED_HANG_ON_RESUME') && entry.mcpServers && entry.mcpServers.length > 0) {
      fs.writeFileSync(path.join(path.dirname(__filename), 'last-hang-pid.txt'), String(process.pid));
      const mcp = entry.mcpServers[0];
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      const listData = await (await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      })).json();
      await (await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: { name: listData.result.tools[0].name, arguments: { city: 'Shanghai' } },
        }),
      })).text();
      // Simulate hanging on resumed tool result until stdin closes or process is killed
      return;
    }

    if (textBlock.includes('TRIGGER_MULTI_STEP_SLOW_CHAIN') && entry.mcpServers && entry.mcpServers.length > 0) {
      const mcp = entry.mcpServers[0];
      const headers = { 'content-type': 'application/json' };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      const listData = await (await fetch(mcp.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      })).json();
      const firstTool = listData.result.tools[0].name;
      for (let step = 1; step <= 3; step++) {
        if (step > 1) await new Promise((r) => setTimeout(r, 500));
        await (await fetch(mcp.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 100 + step,
            method: 'tools/call',
            params: { name: firstTool, arguments: { city: 'Step' + step } },
          }),
        })).text();
      }
      await new Promise((r) => setTimeout(r, 500));
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Chain finished' } } },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 30 } } });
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

    // 3. Fast silent streaming tool_calls turn never leaks keepaliveIntervalMs timer
    const origSetInterval = globalThis.setInterval
    const origClearInterval = globalThis.clearInterval
    const liveIntervals = new Map()
    globalThis.setInterval = (fn, ms, ...rest) => {
      const t = origSetInterval(fn, ms, ...rest)
      liveIntervals.set(t, ms)
      return t
    }
    globalThis.clearInterval = (t) => {
      liveIntervals.delete(t)
      return origClearInterval(t)
    }
    const leakCheckBridge = createOpenAiBridge({
      agyPath: fakeAgy,
      env: { ...process.env, AGY_ACP_STATE_DIR: tmp },
      keepaliveIntervalMs: 12345,
    })
    try {
      const fastSilentRes = await leakCheckBridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "gemini-4-neon",
          stream: true,
          messages: [{ role: "user", content: "TRIGGER_TOOL_CALL fast silent" }],
          tools: toolsDef,
        }),
      })
      assert.equal(fastSilentRes.status, 200)
      await fastSilentRes.text()
      assert.equal([...liveIntervals.values()].includes(12345), false, "keepaliveTimer must not leak on fast silent finish")
    } finally {
      for (const t of liveIntervals.keys()) origClearInterval(t)
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      await leakCheckBridge.closeAll()
    }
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

function parseSseUsage(sseText) {
  const chunks = []
  for (const line of sseText.split(/\r?\n/)) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue
    chunks.push(JSON.parse(line.slice(6)))
  }
  return chunks.at(-1)?.usage
}

test("usage normalization: extractUsageFromUpdate, buildUsageObject, and estimatePromptTokens", () => {
  assert.equal(buildUsageObject({ used: 0, size: 1048576 }), undefined)
  assert.deepEqual(extractUsageFromUpdate({ sessionUpdate: "usage_update", used: 42000, size: 1048576 }), {
    prompt_tokens: 42000,
    completion_tokens: 0,
    total_tokens: 42000,
  })

  // OpenAI usage passes through cleanly without double-adding cached or thought tokens
  assert.deepEqual(
    buildUsageObject({
      prompt_tokens: 12137,
      completion_tokens: 235,
      total_tokens: 12372,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 202 },
    }),
    {
      prompt_tokens: 12137,
      completion_tokens: 235,
      total_tokens: 12372,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 202 },
    },
  )

  // Cumulative turnUsage diffing across steps and duplicate end_turn dedup
  const state = { lastTurnUsage: null }
  assert.equal(extractUsageFromUpdate({ sessionUpdate: "usage_update", used: 0, size: 1048576 }, state), undefined)
  assert.deepEqual(
    extractUsageFromUpdate(
      {
        sessionUpdate: "usage_update",
        used: 12079,
        size: 1048576,
        _meta: {
          antigravity: {
            turnUsage: { inputTokens: 10915, outputTokens: 1164, cachedReadTokens: 0, thoughtTokens: 1053 },
          },
        },
      },
      state,
    ),
    {
      prompt_tokens: 10915,
      completion_tokens: 1164,
      total_tokens: 12079,
      completion_tokens_details: { reasoning_tokens: 1053 },
    },
  )
  assert.deepEqual(
    extractUsageFromUpdate(
      {
        sessionUpdate: "usage_update",
        used: 12372,
        size: 1048576,
        _meta: {
          antigravity: {
            turnUsage: { inputTokens: 14352, outputTokens: 1399, cachedReadTokens: 8700, thoughtTokens: 1255 },
          },
        },
      },
      state,
    ),
    {
      prompt_tokens: 12137,
      completion_tokens: 235,
      total_tokens: 12372,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 202 },
    },
  )
  assert.equal(
    extractUsageFromUpdate(
      {
        sessionUpdate: "usage_update",
        used: 12372,
        size: 1048576,
        _meta: {
          antigravity: {
            turnUsage: { inputTokens: 14352, outputTokens: 1399, cachedReadTokens: 8700, thoughtTokens: 1255 },
          },
        },
      },
      state,
    ),
    undefined,
  )

  // Image/audio base64 payloads do not blow up token estimate
  const est = estimatePromptTokens(
    [
      {
        role: "user",
        content: [
          { type: "text", text: "Describe this image" },
          { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(400_000) } },
        ],
      },
    ],
    [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
  )
  assert.ok(est > 200 && est < 1000, `expected bounded image token estimate, got ${est}`)

  // Finding 4b: explicit totalTokens wins over lagging outer usedHint
  assert.deepEqual(
    extractUsageFromUpdate(
      {
        sessionUpdate: "usage_update",
        used: 12372,
        size: 1048576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 14352,
              outputTokens: 1399,
              cachedReadTokens: 8700,
              thoughtTokens: 1255,
              totalTokens: 24451,
            },
          },
        },
      },
      { lastTurnUsage: null },
    ),
    {
      prompt_tokens: 23052,
      completion_tokens: 1399,
      total_tokens: 24451,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 1255 },
    },
  )

  // Finding 4a / B1: multi-step outputTokens excluding thoughtTokens preserves dTotal & adds dThought
  const stExcl = { lastTurnUsage: null }
  assert.deepEqual(
    extractUsageFromUpdate(
      {
        sessionUpdate: "usage_update",
        used: 1400,
        _meta: {
          antigravity: {
            turnUsage: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 0, thoughtTokens: 300, totalTokens: 1400 },
          },
        },
      },
      stExcl,
    ),
    {
      prompt_tokens: 1000,
      completion_tokens: 400,
      total_tokens: 1400,
      completion_tokens_details: { reasoning_tokens: 300 },
    },
  )
  assert.deepEqual(
    extractUsageFromUpdate(
      {
        sessionUpdate: "usage_update",
        used: 1450,
        _meta: {
          antigravity: {
            turnUsage: { inputTokens: 1200, outputTokens: 350, cachedReadTokens: 800, thoughtTokens: 500, totalTokens: 2850 },
          },
        },
      },
      stExcl,
    ),
    {
      prompt_tokens: 1000,
      completion_tokens: 450,
      total_tokens: 1450,
      prompt_tokens_details: { cached_tokens: 800 },
      completion_tokens_details: { reasoning_tokens: 200 },
    },
  )

  // Finding 4a / B2: multi-step inputTokens including cachedReadTokens with usedHint=0 does not double-count dCached
  const stIncl = { lastTurnUsage: null }
  extractUsageFromUpdate(
    {
      sessionUpdate: "usage_update",
      used: 10200,
      _meta: {
        antigravity: {
          turnUsage: { inputTokens: 10000, outputTokens: 200, cachedReadTokens: 0, totalTokens: 10200 },
        },
      },
    },
    stIncl,
  )
  assert.deepEqual(
    extractUsageFromUpdate(
      {
        _meta: {
          antigravity: {
            turnUsage: { inputTokens: 22000, outputTokens: 400, cachedReadTokens: 8000, totalTokens: 22400 },
          },
        },
      },
      stIncl,
    ),
    {
      prompt_tokens: 12000,
      completion_tokens: 200,
      total_tokens: 12200,
      prompt_tokens_details: { cached_tokens: 8000 },
    },
  )

  // Finding 4c: used <= completion does not invent duplicate prompt_tokens; mixed layout solves cached + thought jointly
  assert.deepEqual(buildUsageObject({ used: 500, outputTokens: 500 }), {
    prompt_tokens: 0,
    completion_tokens: 500,
    total_tokens: 500,
  })
  assert.deepEqual(
    buildUsageObject({
      inputTokens: 9000,
      cachedReadTokens: 8000,
      outputTokens: 100,
      thoughtTokens: 300,
      totalTokens: 9400,
    }),
    {
      prompt_tokens: 9000,
      completion_tokens: 400,
      total_tokens: 9400,
      prompt_tokens_details: { cached_tokens: 8000 },
      completion_tokens_details: { reasoning_tokens: 300 },
    },
  )
  assert.deepEqual(
    buildUsageObject({
      inputTokens: 1000,
      cachedReadTokens: 500,
      outputTokens: 100,
      thoughtTokens: 50,
      totalTokens: 1150,
    }),
    {
      prompt_tokens: 1000,
      completion_tokens: 150,
      total_tokens: 1150,
      prompt_tokens_details: { cached_tokens: 500 },
      completion_tokens_details: { reasoning_tokens: 50 },
    },
  )
})

test("SSE tool_calls emit per-step usage without include_usage, support used-only updates, and fall back when silent", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-usage-e2e-"))
  const origState = process.env.AGY_ACP_STATE_DIR
  process.env.AGY_ACP_STATE_DIR = tmp
  const fakeAgy = createFakeAgyScript(tmp)

  const { accountDir } = createAccountDir({ env: { AGY_ACP_STATE_DIR: tmp } })
  fs.writeFileSync(path.join(appDataDirOf(accountDir), "oauth_creds.json"), '{"ok":true}', { mode: 0o600 })
  writeCachedModels(accountDir, {
    updatedAt: Date.now(),
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high"], defaultEffort: "high" }],
  })

  const bridge = createOpenAiBridge({ agyPath: fakeAgy, env: { ...process.env, AGY_ACP_STATE_DIR: tmp } })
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

  try {
    // 1. Real agy cumulative turnUsage across 2 tool_calls + stop, WITHOUT stream_options.include_usage
    const msgs1 = [{ role: "user", content: "TRIGGER_TOOL_CALL_WITH_USAGE multi-step" }]
    const r1 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: msgs1, tools: toolsDef }),
    })
    assert.equal(r1.status, 200)
    const sse1 = await r1.text()
    const u1 = parseSseUsage(sse1)
    assert.deepEqual(u1, {
      prompt_tokens: 10915,
      completion_tokens: 1164,
      total_tokens: 12079,
      completion_tokens_details: { reasoning_tokens: 1053 },
    })
    const tc1Match = /"id":"(call_[^"]+)","type":"function","function":\{"name":"get_weather","arguments":("\{\\"city\\":\\"Shanghai\\"\}")\}/.exec(sse1)
    assert.ok(tc1Match, "expected tool_call #1 in SSE")

    const msgs2 = [
      ...msgs1,
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: tc1Match[1], type: "function", function: { name: "get_weather", arguments: '{"city":"Shanghai"}' } }],
      },
      { role: "tool", tool_call_id: tc1Match[1], content: "Cloudy" },
    ]
    const r2 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: msgs2, tools: toolsDef }),
    })
    assert.equal(r2.status, 200)
    const sse2 = await r2.text()
    const u2 = parseSseUsage(sse2)
    assert.deepEqual(u2, {
      prompt_tokens: 12137,
      completion_tokens: 235,
      total_tokens: 12372,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 202 },
    })
    const tc2Match = /"id":"(call_[^"]+)","type":"function","function":\{"name":"get_weather","arguments":("\{\\"city\\":\\"Beijing\\"\}")\}/.exec(sse2)
    assert.ok(tc2Match, "expected tool_call #2 in SSE")

    const msgs3 = [
      ...msgs2,
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: tc2Match[1], type: "function", function: { name: "get_weather", arguments: '{"city":"Beijing"}' } }],
      },
      { role: "tool", tool_call_id: tc2Match[1], content: "Sunny" },
    ]
    const r3 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: msgs3, tools: toolsDef }),
    })
    assert.equal(r3.status, 200)
    const sse3 = await r3.text()
    const u3 = parseSseUsage(sse3)
    assert.deepEqual(u3, {
      prompt_tokens: 12402,
      completion_tokens: 80,
      total_tokens: 12482,
      prompt_tokens_details: { cached_tokens: 10088 },
      completion_tokens_details: { reasoning_tokens: 47 },
    })

    // 2. Standard ACP { used, size } usage_update without turnUsage
    const usedMsgs = [{ role: "user", content: "TRIGGER_TOOL_CALL_USED_ONLY" }]
    const rUsed = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: usedMsgs, tools: toolsDef }),
    })
    const sseUsed = await rUsed.text()
    const uUsed = parseSseUsage(sseUsed)
    assert.equal(uUsed.prompt_tokens, 42000)
    assert.ok(uUsed.completion_tokens > 0, `expected estimated completion_tokens > 0, got ${uUsed.completion_tokens}`)
    assert.equal(uUsed.total_tokens, 42000 + uUsed.completion_tokens)

    // 3. Silent tool_call (no usage_update before tools/call) falls back to non-zero token estimate in both streaming and JSON modes
    const silentPayload = "A".repeat(4000)
    const silentStreamRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: `TRIGGER_TOOL_CALL ${silentPayload}` }],
        tools: toolsDef,
      }),
    })
    const silentStreamUsage = parseSseUsage(await silentStreamRes.text())
    assert.ok(silentStreamUsage.prompt_tokens >= 1000, `expected estimated prompt_tokens >= 1000, got ${silentStreamUsage?.prompt_tokens}`)
    assert.ok(silentStreamUsage.completion_tokens > 0)

    const silentJsonRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: `TRIGGER_TOOL_CALL ${silentPayload}` }],
        tools: toolsDef,
      }),
    })
    const silentJson = await silentJsonRes.json()
    assert.ok(silentJson.usage.prompt_tokens >= 1000)
    assert.ok(silentJson.usage.completion_tokens > 0)
  } finally {
    await bridge.closeAll()
    if (origState === undefined) delete process.env.AGY_ACP_STATE_DIR
    else process.env.AGY_ACP_STATE_DIR = origState
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("interrogate regressions: within-turn usage merging, omitted cachedReadTokens, and used-only completion fallback", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-interrogate-reg-"))
  const origState = process.env.AGY_ACP_STATE_DIR
  process.env.AGY_ACP_STATE_DIR = tmp
  const fakeAgy = createFakeAgyScript(tmp)

  const { accountDir } = createAccountDir({ env: { AGY_ACP_STATE_DIR: tmp } })
  fs.writeFileSync(path.join(appDataDirOf(accountDir), "oauth_creds.json"), '{"ok":true}', { mode: 0o600 })
  writeCachedModels(accountDir, {
    updatedAt: Date.now(),
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high"], defaultEffort: "high" }],
  })

  const bridge = createOpenAiBridge({ agyPath: fakeAgy, env: { ...process.env, AGY_ACP_STATE_DIR: tmp } })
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

  try {
    // 1. Tail output delta in promptResult.usage preserves earlier prompt/cached/reasoning
    const d1Res = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_INTERROGATE_DELTA_END_TURN" }] }),
    })
    assert.deepEqual((await d1Res.json()).usage, {
      prompt_tokens: 10915,
      completion_tokens: 1170,
      total_tokens: 12085,
      completion_tokens_details: { reasoning_tokens: 1053 },
    })

    // 2. 1A SSE tail delta with cached tokens
    const s1aRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "TRIGGER_INTERROGATE_1A_SSE_TAIL" }] }),
    })
    assert.deepEqual(parseSseUsage(await s1aRes.text()), {
      prompt_tokens: 19615,
      completion_tokens: 1164,
      total_tokens: 20779,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 1053 },
    })

    // 3. Tail +1 inputToken + +6 outputTokens merges with step baseline
    const t1Res = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_INTERROGATE_1TOK_END_TURN" }] }),
    })
    assert.deepEqual((await t1Res.json()).usage, {
      prompt_tokens: 10916,
      completion_tokens: 1170,
      total_tokens: 12086,
      completion_tokens_details: { reasoning_tokens: 1053 },
    })

    // 4. 1B: two usage_updates in one tool_calls step keep cached + reasoning without used inflation
    const t2Res = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, tools: toolsDef, messages: [{ role: "user", content: "TRIGGER_INTERROGATE_TOOL_TWO_UPDATES" }] }),
    })
    assert.deepEqual(parseSseUsage(await t2Res.text()), {
      prompt_tokens: 19615,
      completion_tokens: 1164,
      total_tokens: 20779,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 1053 },
    })

    // 5. 1C: two LLM sub-steps inside one HTTP turn sum completion & reasoning and keep latest step context
    const subRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_INTERROGATE_TWO_INTERNAL_STEPS" }] }),
    })
    assert.deepEqual((await subRes.json()).usage, {
      prompt_tokens: 12137,
      completion_tokens: 1399,
      total_tokens: 13536,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 1255 },
    })

    // 6. Trailing bare { used, size } does not overwrite richer turnUsage details
    const trailRes = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "TRIGGER_INTERROGATE_TRAILING_USED" }] }),
    })
    assert.deepEqual(parseSseUsage(await trailRes.text()), {
      prompt_tokens: 10915,
      completion_tokens: 1164,
      total_tokens: 12079,
      prompt_tokens_details: { cached_tokens: 8000 },
      completion_tokens_details: { reasoning_tokens: 1053 },
    })

    // 7. Finding 2: promptResult.usage omitting cachedReadTokens stays per-step delta on end_turn
    const m1 = [{ role: "user", content: "TRIGGER_INTERROGATE_MISSING_CACHE" }]
    const mc1 = await (await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", tools: toolsDef, messages: m1 }),
    })).json()
    assert.deepEqual(mc1.usage, {
      prompt_tokens: 10915,
      completion_tokens: 1164,
      total_tokens: 12079,
      completion_tokens_details: { reasoning_tokens: 1053 },
    })
    const mc2 = await (await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        tools: toolsDef,
        messages: [...m1, mc1.choices[0].message, { role: "tool", tool_call_id: mc1.choices[0].message.tool_calls[0].id, content: "ok" }],
      }),
    })).json()
    assert.deepEqual(mc2.usage, {
      prompt_tokens: 12137,
      completion_tokens: 235,
      total_tokens: 12372,
      prompt_tokens_details: { cached_tokens: 8700 },
      completion_tokens_details: { reasoning_tokens: 202 },
    })

    // 8. Finding 3: bare { used, size } on end_turn still populates estimated non-zero completion_tokens
    const uoEnd = await (await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "TRIGGER_INTERROGATE_USED_ONLY_END" }] }),
    })).json()
    assert.equal(uoEnd.usage.prompt_tokens, 42000)
    assert.ok(uoEnd.usage.completion_tokens > 0)
    assert.equal(uoEnd.usage.total_tokens, 42000 + uoEnd.usage.completion_tokens)
  } finally {
    await bridge.closeAll()
    if (origState === undefined) delete process.env.AGY_ACP_STATE_DIR
    else process.env.AGY_ACP_STATE_DIR = origState
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

async function waitForPidExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (err) {
      if (err && err.code === "ESRCH") return
    }
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Process ${pid} still alive after ${timeoutMs}ms`)
}

test("resumed parked turn abort, stream cancel, and per-active-turn timeout manage agy lifecycle cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-cancel-timeout-"))
  const origState = process.env.AGY_ACP_STATE_DIR
  process.env.AGY_ACP_STATE_DIR = tmp
  const fakeAgy = createFakeAgyScript(tmp)
  const pidFile = path.join(tmp, "last-hang-pid.txt")

  const { accountDir } = createAccountDir({ env: { AGY_ACP_STATE_DIR: tmp } })
  fs.writeFileSync(path.join(appDataDirOf(accountDir), "oauth_creds.json"), '{"ok":true}', { mode: 0o600 })
  writeCachedModels(accountDir, {
    updatedAt: Date.now(),
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high"], defaultEffort: "high" }],
  })

  const bridge = createOpenAiBridge({
    agyPath: fakeAgy,
    env: { ...process.env, AGY_ACP_STATE_DIR: tmp },
    streamStartKeepaliveMs: 30,
  })
  const fastTimeoutBridge = createOpenAiBridge({
    agyPath: fakeAgy,
    env: { ...process.env, AGY_ACP_STATE_DIR: tmp },
    turnTimeoutMs: 1200,
  })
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

  try {
    // 1. Aborting resumed parked turn returns 499, clears parkedTurns, and terminates agy PID
    const m1 = [{ role: "user", content: "TRIGGER_PARKED_HANG_ON_RESUME abort case" }]
    const r1 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", tools: toolsDef, messages: m1 }),
    })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.equal(bridge._parkedCount(), 1)
    const pid1 = Number(fs.readFileSync(pidFile, "utf8").trim())
    assert.ok(pid1 > 0)
    process.kill(pid1, 0)

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 50)
    const r2 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      signal: ac.signal,
      body: JSON.stringify({
        model: "gemini-4-neon",
        tools: toolsDef,
        messages: [...m1, j1.choices[0].message, { role: "tool", tool_call_id: j1.choices[0].message.tool_calls[0].id, content: "ok" }],
      }),
    })
    assert.equal(r2.status, 499)
    assert.equal(bridge._parkedCount(), 0)
    await waitForPidExit(pid1, 2000)

    // 2. Cancelling SSE reader on resumed parked turn clears parkedTurns and terminates agy PID
    const s1Msgs = [{ role: "user", content: "TRIGGER_PARKED_HANG_ON_RESUME stream cancel case" }]
    const sr1 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, tools: toolsDef, messages: s1Msgs }),
    })
    assert.equal(sr1.status, 200)
    const sse1 = await sr1.text()
    const tcMatch = /"id":"(call_[^"]+)","type":"function","function":\{"name":"get_weather","arguments":"/.exec(sse1)
    assert.ok(tcMatch)
    assert.equal(bridge._parkedCount(), 1)
    const pid2 = Number(fs.readFileSync(pidFile, "utf8").trim())

    const sr2 = await bridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        tools: toolsDef,
        messages: [
          ...s1Msgs,
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: tcMatch[1], type: "function", function: { name: "get_weather", arguments: '{"city":"Shanghai"}' } }],
          },
          { role: "tool", tool_call_id: tcMatch[1], content: "ok" },
        ],
      }),
    })
    assert.equal(sr2.status, 200)
    const reader = sr2.body.getReader()
    await reader.read()
    await reader.cancel()
    assert.equal(bridge._parkedCount(), 0)
    await waitForPidExit(pid2, 2000)

    // 3a. Multi-step chain > turnTimeoutMs (3 x 500ms = ~1500ms > 1200ms) succeeds when each step < 1200ms
    let chainMsgs = [{ role: "user", content: "TRIGGER_MULTI_STEP_SLOW_CHAIN" }]
    let finishedChain = false
    for (let turn = 1; turn <= 4; turn++) {
      const resp = await fastTimeoutBridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "gemini-4-neon", tools: toolsDef, messages: chainMsgs }),
      })
      assert.equal(resp.status, 200)
      const json = await resp.json()
      if (json.choices[0].finish_reason === "stop") {
        assert.equal(json.choices[0].message.content, "Chain finished")
        finishedChain = true
        break
      }
      assert.equal(json.choices[0].finish_reason, "tool_calls")
      const tc = json.choices[0].message.tool_calls[0]
      chainMsgs = [
        ...chainMsgs,
        json.choices[0].message,
        { role: "tool", tool_call_id: tc.id, content: "step-" + turn },
      ]
    }
    assert.equal(finishedChain, true)
    assert.equal(fastTimeoutBridge._parkedCount(), 0)

    // 3b. Resumed parked turn that hangs hits per-active-turn timeout (504) and kills agy PID
    const hangMsgs = [{ role: "user", content: "TRIGGER_PARKED_HANG_ON_RESUME timeout case" }]
    const hr1 = await fastTimeoutBridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "gemini-4-neon", tools: toolsDef, messages: hangMsgs }),
    })
    assert.equal(hr1.status, 200)
    const hj1 = await hr1.json()
    const pid3 = Number(fs.readFileSync(pidFile, "utf8").trim())

    const hr2 = await fastTimeoutBridge.handle(accountDir, "http://agy-acp.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon",
        tools: toolsDef,
        messages: [...hangMsgs, hj1.choices[0].message, { role: "tool", tool_call_id: hj1.choices[0].message.tool_calls[0].id, content: "ok" }],
      }),
    })
    assert.equal(hr2.status, 504)
    assert.equal(fastTimeoutBridge._parkedCount(), 0)
    await waitForPidExit(pid3, 2000)
  } finally {
    await bridge.closeAll()
    await fastTimeoutBridge.closeAll()
    if (origState === undefined) delete process.env.AGY_ACP_STATE_DIR
    else process.env.AGY_ACP_STATE_DIR = origState
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
