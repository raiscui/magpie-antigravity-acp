import { randomUUID } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { appDataDirOf } from "./accounts.mjs"

export const INPUT_BUDGET_BYTES = 180_000

const require = createRequire(import.meta.url)
const USER_STEP = 14
const MODEL_STEP = 15
const DONE = 3

const SCHEMA = `CREATE TABLE trajectory_meta (trajectory_id text,cascade_id text,trajectory_type integer,source integer,PRIMARY KEY (trajectory_id));
CREATE TABLE steps (idx integer,step_type integer NOT NULL DEFAULT 0,status integer NOT NULL DEFAULT 0,has_subtrajectory numeric NOT NULL DEFAULT false,metadata blob,error_details blob,permissions blob,task_details blob,render_info blob,step_payload blob,step_format integer NOT NULL DEFAULT 0,PRIMARY KEY (idx));
CREATE INDEX idx_steps_status ON steps(status);
CREATE INDEX idx_steps_step_type ON steps(step_type);
CREATE TABLE gen_metadata (idx integer,data blob,size integer NOT NULL DEFAULT 0,PRIMARY KEY (idx));
CREATE TABLE executor_metadata (idx integer,data blob,PRIMARY KEY (idx));
CREATE TABLE parent_references (idx integer,data blob,PRIMARY KEY (idx));
CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main",data blob,PRIMARY KEY (id));
CREATE TABLE battle_mode_infos (idx integer,data blob,PRIMARY KEY (idx));`

function varint(n) {
  const out = []
  let v = BigInt(n)
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v) b |= 0x80
    out.push(b)
  } while (v)
  return Buffer.from(out)
}

export function encode(msg) {
  const out = []
  for (const [field, v] of msg) {
    if (v === undefined || v === null) continue
    if (typeof v === "number" || typeof v === "bigint") {
      out.push(varint((field << 3) | 0), varint(v))
      continue
    }
    const b = Array.isArray(v) ? encode(v) : Buffer.isBuffer(v) ? v : Buffer.from(String(v))
    out.push(varint((field << 3) | 2), varint(b.length), b)
  }
  return Buffer.concat(out)
}

const stamp = (ms) => [
  [1, Math.floor(ms / 1000)],
  [2, (ms % 1000) * 1e6],
]
const hex = () => randomUUID().replace(/-/g, "")

let opener
function loadOpener() {
  if (opener !== undefined) return opener
  opener = null
  try {
    const { Database } = require("bun:sqlite")
    if (typeof Database === "function") {
      opener = (file) => {
        const db = new Database(file, { create: true })
        return {
          exec: (sql) => db.exec(sql),
          run: (sql, ...args) => db.prepare(sql).run(...args),
          close: () => db.close(true),
        }
      }
      return opener
    }
  } catch {}
  try {
    const { DatabaseSync } = require("node:sqlite")
    if (typeof DatabaseSync === "function") {
      opener = (file) => {
        const db = new DatabaseSync(file)
        return {
          exec: (sql) => db.exec(sql),
          run: (sql, ...args) => db.prepare(sql).run(...args),
          close: () => db.close(),
        }
      }
      return opener
    }
  } catch {}
  return opener
}

export function canSeed() {
  return Boolean(loadOpener())
}

export function workspaceUri(dir, win = process.platform === "win32") {
  const esc = (p) => p.replace(/[%#?]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  if (!win) return `file://${esc(dir)}`
  const p = dir.replace(/^\\\\[?.]\\(?:UNC\\)?/i, (m) => (/UNC/i.test(m) ? "\\\\" : "")).replace(/\\/g, "/")
  if (p.startsWith("//")) return `file:${esc(p)}`
  return `file:///${esc(p.replace(/^\/+/, ""))}`
}

export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8")
}

/**
 * Splits `text` into chunks each at most `maxBytes` UTF-8 bytes, preferring newline
 * boundaries and never splitting surrogate pairs or multi-byte characters.
 */
export function splitUtf8Chunks(text, maxBytes = INPUT_BUDGET_BYTES) {
  const str = String(text ?? "")
  if (!str) return []
  if (utf8Bytes(str) <= maxBytes) return [str]

  const chunks = []
  let start = 0
  while (start < str.length) {
    let end = start
    let bytes = 0
    let lastNewline = -1
    while (end < str.length) {
      const code = str.charCodeAt(end)
      const isHigh = code >= 0xd800 && code <= 0xdbff
      const charLen = isHigh && end + 1 < str.length ? 2 : 1
      const cp = str.codePointAt(end)
      const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
      if (bytes + charBytes > maxBytes) break
      if (str[end] === "\n") lastNewline = end + 1
      bytes += charBytes
      end += charLen
    }
    if (end === start) {
      const cp = str.codePointAt(start)
      end = start + (cp > 0xffff ? 2 : 1)
    } else if (end < str.length && lastNewline > start && lastNewline >= start + Math.floor((end - start) * 0.5)) {
      end = lastNewline
    }
    chunks.push(str.slice(start, end))
    start = end
  }
  return chunks
}

function formatMessageText(m, extractMessagePartsFn, isLastUser) {
  const { text, mediaBlocks } = extractMessagePartsFn(m, isLastUser)
  if (m.role === "user") {
    return { text: text ? `User:\n${text}` : "", mediaBlocks }
  }
  if (m.role === "assistant") {
    const parts = []
    if (text) parts.push(text)
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        parts.push(`[called ${tc.function?.name || "tool"} ${tc.function?.arguments || "{}"} (${tc.id || ""})]`)
      }
    }
    return { text: parts.length ? `Assistant:\n${parts.join("\n")}` : "", mediaBlocks }
  }
  if (m.role === "tool") {
    return { text: `Tool result (${m.tool_call_id || ""}):\n${text}`, mediaBlocks }
  }
  return { text, mediaBlocks }
}

/**
 * Splits a large conversation into `seedSteps` (written to agy's SQLite store, each <= maxBytes)
 * and `finalPromptBlocks` (sent via `session/prompt`, <= maxBytes).
 */
export function buildSeedSteps(msgs, systemText, extractMessagePartsFn, { maxBytes = INPUT_BUDGET_BYTES } = {}) {
  const seedSteps = []

  if (systemText) {
    const sysPrefixed = `System:\n${systemText}`
    for (const chunk of splitUtf8Chunks(sysPrefixed, maxBytes)) {
      seedSteps.push({ role: "user", text: chunk })
    }
  }

  for (let i = 0; i < msgs.length - 1; i++) {
    const m = msgs[i]
    const { text } = formatMessageText(m, extractMessagePartsFn, false)
    if (!text) continue
    if (m.role === "assistant") {
      seedSteps.push({ role: "model", text })
    } else {
      for (const chunk of splitUtf8Chunks(text, maxBytes)) {
        seedSteps.push({ role: "user", text: chunk })
      }
    }
  }

  const last = msgs.at(-1)
  const { text: lastText, mediaBlocks } = formatMessageText(last, extractMessagePartsFn, last?.role === "user")
  const finalPromptBlocks = []

  if (lastText) {
    const chunks = splitUtf8Chunks(lastText, maxBytes)
    if (chunks.length > 1) {
      for (let i = 0; i < chunks.length - 1; i++) {
        seedSteps.push({ role: "user", text: chunks[i] })
      }
    }
    const tail = chunks.at(-1)
    if (tail) finalPromptBlocks.push({ type: "text", text: tail })
  }
  for (const mb of mediaBlocks) finalPromptBlocks.push(mb)

  return { seedSteps, finalPromptBlocks }
}

export function writeSeededConversation(accountDir, steps, { cwd = accountDir, now = Date.now(), win = process.platform === "win32" } = {}) {
  const open = loadOpener()
  if (!open) return null
  const ac = appDataDirOf(accountDir)
  const id = randomUUID()
  const traj = randomUUID()
  const dir = path.join(ac, "conversations")
  const file = path.join(dir, `${id}.db`)
  let db
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(path.join(ac, "brain", id), { recursive: true, mode: 0o700 })
    db = open(file)
    db.exec("PRAGMA page_size=32768; PRAGMA journal_mode=WAL; PRAGMA user_version=1")
    db.exec(SCHEMA)
    db.exec("BEGIN")
    db.run("INSERT INTO trajectory_meta VALUES (?,?,4,17)", traj, id)
    const uri = workspaceUri(cwd, win)
    db.run(
      "INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)",
      encode([
        [1, [[1, uri], [3, ""]]],
        [2, stamp(now)],
        [3, randomUUID()],
        [6, id],
        [7, uri],
        [25, 1],
      ]),
    )
    let turn = -1
    steps.forEach((s, idx) => {
      const user = s.role === "user"
      if (user && (idx === 0 || steps[idx - 1].role !== "user")) turn++
      const at = now - (steps.length - idx) * 1000
      const meta = [
        [1, stamp(at)],
        [3, user ? 4 : 2],
        [12, randomUUID()],
        [20, [[1, traj], [2, idx || undefined], [3, Math.max(turn, 0) || undefined], [4, id]]],
        [35, hex()],
      ]
      const body = user ? [19, [[2, s.text], [3, [[1, s.text]]], [4, ""]]] : [20, [[1, s.text], [8, s.text]]]
      const type = user ? USER_STEP : MODEL_STEP
      db.run(
        "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?,?,?,?,?)",
        idx,
        type,
        DONE,
        encode(meta),
        encode([[1, type], [4, DONE], [5, meta], body]),
      )
    })
    db.exec("COMMIT")
    db.close()
    db = null
    return id
  } catch (err) {
    try { db?.close() } catch {}
    fs.rmSync(path.join(ac, "brain", id), { recursive: true, force: true })
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      fs.rmSync(file + suffix, { force: true })
    }
    throw err
  }
}

export function deleteSeededConversation(accountDir, id) {
  if (!accountDir || !id) return
  const ac = appDataDirOf(accountDir)
  try { fs.rmSync(path.join(ac, "brain", id), { recursive: true, force: true }) } catch {}
  const base = path.join(ac, "conversations", `${id}.db`)
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try { fs.rmSync(base + suffix, { force: true }) } catch {}
  }
}
