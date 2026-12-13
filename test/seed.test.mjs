import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { appDataDirOf, createAccountDir } from "../src/accounts.mjs"
import {
  buildSeedSteps,
  canSeed,
  deleteSeededConversation,
  splitUtf8Chunks,
  utf8Bytes,
  writeSeededConversation,
} from "../src/seed.mjs"

test("splitUtf8Chunks splits multi-byte text cleanly within maxBytes", () => {
  const sample = ("你好世界abc\n").repeat(500)
  const chunks = splitUtf8Chunks(sample, 1024)
  assert.ok(chunks.length > 1)
  for (const c of chunks) {
    assert.ok(utf8Bytes(c) <= 1024)
  }
  assert.equal(chunks.join(""), sample)
})

test("buildSeedSteps splits 300 KB system prompt and keeps user prompt intact", () => {
  const bigSystem = ("# Skill Rule\n这是一段超长的技能说明。\n").repeat(7000)
  assert.ok(utf8Bytes(bigSystem) > 250_000)

  const { seedSteps, finalPromptBlocks } = buildSeedSteps(
    [{ role: "user", content: "你好" }],
    bigSystem,
    (m) => ({ text: m.content, mediaBlocks: [] }),
  )

  assert.ok(seedSteps.length >= 2)
  for (const step of seedSteps) {
    assert.equal(step.role, "user")
    assert.ok(utf8Bytes(step.text) <= 180_000)
  }
  assert.equal(finalPromptBlocks.length, 1)
  assert.equal(finalPromptBlocks[0].text, "User:\n你好")
})

test("writeSeededConversation and deleteSeededConversation manage SQLite DB", () => {
  assert.equal(canSeed(), true)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-seed-test-"))
  try {
    const { accountDir } = createAccountDir({ env: { AGY_ACP_STATE_DIR: tmp } })
    const id = writeSeededConversation(
      accountDir,
      [
        { role: "user", text: "System:\nHello" },
        { role: "model", text: "Understood" },
      ],
      { cwd: accountDir },
    )
    assert.ok(id)
    const dbFile = path.join(appDataDirOf(accountDir), "conversations", `${id}.db`)
    const brainDir = path.join(appDataDirOf(accountDir), "brain", id)
    assert.equal(fs.existsSync(dbFile), true)
    assert.equal(fs.existsSync(brainDir), true)
    assert.ok(fs.statSync(dbFile).size > 0)

    deleteSeededConversation(accountDir, id)
    assert.equal(fs.existsSync(dbFile), false)
    assert.equal(fs.existsSync(brainDir), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
