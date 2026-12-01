import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { parseMarkdown } from "../../src/chunker.ts";

async function call(child: ChildProcessWithoutNullStreams, id: number, name: string, args: Record<string, unknown>, timeoutMs = 30000): Promise<any> {
  const response = new Promise<any>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => { child.stdout.off("data", onData); reject(new Error(`MCP timeout: ${name}`)); }, timeoutMs);
    const onData = (chunk: string) => {
      buffer += chunk;
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line) continue;
        try {
          const value = JSON.parse(line);
          if (value.id === id) { child.stdout.off("data", onData); clearTimeout(timer); resolve(value); return; }
          /* skip notifications or responses with different id */
        } catch { /* skip non-JSON lines */ }
      }
    };
    child.stdout.setEncoding("utf8"); child.stdout.on("data", onData);
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  return response;
}

async function withStore(run: (request: (name: string, args: Record<string, unknown>) => Promise<any>, child: ChildProcessWithoutNullStreams) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "remme-mcp-"));
  writeFileSync(join(root, "config.json"), JSON.stringify({ dbPath: join(root, "memory.db"), memoryDir: join(root, "memory"), importsDir: join(root, "imports") }));
  const child = spawn(process.execPath, ["dist/cli.js", "mcp"], { env: { ...process.env, HOME: root, USERPROFILE: root, REMME_CONFIG: join(root, "config.json"), REMME_DISABLE_EMBEDDING: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let id = 0;
  const request = async (name: string, args: Record<string, unknown>) => {
    const result = await call(child, ++id, name, args);
    assert.equal(result.result.isError, false, JSON.stringify(result));
    return JSON.parse(result.result.content[0].text);
  };
  try { await run(request, child); } finally { child.kill(); await closed; rmSync(root, { recursive: true, force: true }); }
}

// ============================================================
// MCP stdio: handshake and tool discovery
// ============================================================

test("MCP stdio: handshake and tool discovery", async () => {
  const child = spawn(process.execPath, ["dist/cli.js", "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.stdout.setEncoding("utf8"); child.stdout.on("data", (x) => { output += x; });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  await new Promise((r) => setTimeout(r, 300));
  child.kill(); await closed;
  assert.match(output, /"serverInfo"/);
  assert.match(output, /memory_search/);
});

// ============================================================
// MCP memory: CRUD and knowledge lifecycle
// ============================================================

test("MCP memory: CRUD lifecycle with knowledge promotion and linking", async () => {
  await withStore(async (request) => {
    const created = await request("memory_write", { content: "SQLite decision 决策库", knowledgeType: "decision", status: "candidate", tags: ["sqlite"], importance: 9, project: "remme", entities: ["database.ts"] });
    const original = parseMarkdown((await request("memory_read", { path: created.path })).content).metadata;
    const second = await request("memory_write", { content: "Other decision" });
    await request("memory_link", { source: created.path, target: second.path, relationType: "supports" });
    await request("memory_promote", { path: created.path, status: "verified" });
    const read = await request("memory_read", { path: created.path });
    const promoted = parseMarkdown(read.content).metadata;
    assert.deepEqual(promoted, { ...original, status: "verified" });
    assert.equal(read.relations.length, 1);
    assert.ok(read.provenance.some((event: any) => event.event_type === "status:verified"));
  });
});

test("MCP memory: search with project, tags and entity filters", async () => {
  await withStore(async (request) => {
    await request("memory_write", { content: "SQLite decision 决策库", knowledgeType: "decision", status: "candidate", tags: ["sqlite"], importance: 9, project: "remme", entities: ["database.ts"] });
    const search = await request("memory_search", { query: "SQLite", project: "remme", tags: ["sqlite"], entity: "database.ts" });
    assert.equal(search.mode, "text-only");
    assert.equal(search.results.length, 1);
    assert.equal((await request("memory_search", { query: "库" })).results.length, 1);
  });
});

test("MCP memory: update replaces content and preserves relations", async () => {
  await withStore(async (request) => {
    const created = await request("memory_write", { content: "SQLite decision" });
    const second = await request("memory_write", { content: "Other" });
    await request("memory_link", { source: created.path, target: second.path, relationType: "supports" });
    await request("memory_update", { path: created.path, content: "Replacement PostgreSQL decision" });
    assert.equal((await request("memory_search", { query: "SQLite" })).results.length, 0);
    assert.equal((await request("memory_read", { path: created.path })).relations.length, 1);
  });
});

// ============================================================
// MCP memory: filters and validation
// ============================================================

test("MCP memory: date, entity, project and list filters apply before limiting candidates", async () => {
  await withStore(async (request) => {
    for (let i = 0; i < 105; i++) await request("memory_write", { content: `sharedkeyword unique${i}`, project: "common" });
    const created = await request("memory_write", { content: "sharedkeyword rare record", project: "rare", entities: ["target.ts"] });
    const found = await request("memory_search", { query: "sharedkeyword", project: "rare" });
    assert.equal(found.results.length, 1);
    assert.equal(found.results[0].path, created.path);
    assert.equal((await request("memory_search", { query: "sharedkeyword", dateFrom: "2099-01-01" })).results.length, 0);
    assert.equal((await request("memory_search", { query: "sharedkeyword", entity: "missing" })).results.length, 0);
    assert.equal((await request("memory_search", { query: "sharedkeyword", entity: "target.ts" })).results.length, 1);
    assert.equal((await request("memory_list", { limit: 1, project: "rare" })).files.length, 1);
    assert.equal((await request("memory_list", { project: "missing" })).files.length, 0);
  });
});

test("MCP memory: validates required arguments and bounds before writing", async () => {
  await withStore(async (request, child) => {
    for (const [name, args] of [["memory_write", {}], ["memory_write", { content: "" }], ["memory_write", { content: 12 }], ["memory_search", { query: "test", limit: -1 }], ["memory_write", { content: "test", importance: 99 }], ["memory_promote", { path: "x", status: "invalid" }]] as const) {
      const result = await call(child, 500, name, args);
      assert.equal(result.result.isError, true, JSON.stringify(result));
    }
    assert.deepEqual((await request("memory_list", {})).files, []);
  });
});

// ============================================================
// MCP import: dry-run, import, status, search, rollback
// ============================================================

test("MCP import: dry-run, import, status, search, rollback workflow", async () => {
  const root = mkdtempSync(join(tmpdir(), "remme-mcp-import-"));
  const source = join(root, "openclaw-source");
  mkdirSync(join(source, "memory", "technical"), { recursive: true });
  writeFileSync(join(source, "MEMORY.md"), "---\nimportance: 7\n---\n# OpenClaw Memory\nCore memory from OpenClaw.");
  writeFileSync(join(source, "memory/technical/sqlite.md"), "---\nimportance: 6\ntags: [\"sqlite\"]\n---\n# SQLite Setup\nUsing sqlite-vec for vector search.");
  writeFileSync(join(root, "config.json"), JSON.stringify({ dbPath: join(root, "memory.db"), memoryDir: join(root, "memory"), importsDir: join(root, "imports") }));
  const child = spawn(process.execPath, ["dist/cli.js", "mcp"], { env: { ...process.env, HOME: root, USERPROFILE: root, REMME_CONFIG: join(root, "config.json"), REMME_DISABLE_EMBEDDING: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    const dryRun = await call(child, 1, "memory_import", { source, dryRun: true, embedding: "skip" });
    assert.equal(JSON.parse(dryRun.result.content[0].text).status, "dry-run");
    const importRes = await call(child, 2, "memory_import", { source, embedding: "skip" });
    const importResult = JSON.parse(importRes.result.content[0].text);
    assert.equal(importResult.status, "completed");
    const status = await call(child, 3, "memory_import_status", {});
    assert.equal(JSON.parse(status.result.content[0].text).imports[0].status, "completed");
    const search = await call(child, 4, "memory_search", { query: "SQLite" });
    assert.ok(JSON.parse(search.result.content[0].text).results.length > 0);
    const rollback = await call(child, 5, "memory_import_rollback", { importId: importResult.importId, confirm: true });
    assert.equal(JSON.parse(rollback.result.content[0].text).status, "rolled-back");
    const searchAfter = await call(child, 6, "memory_search", { query: "SQLite" });
    assert.equal(JSON.parse(searchAfter.result.content[0].text).results.length, 0);
  } finally { child.kill(); await closed; rmSync(root, { recursive: true, force: true }); }
});

test("MCP import rollback: requires confirm=true", async () => {
  const root = mkdtempSync(join(tmpdir(), "remme-mcp-rollback-"));
  writeFileSync(join(root, "config.json"), JSON.stringify({ dbPath: join(root, "memory.db"), memoryDir: join(root, "memory"), importsDir: join(root, "imports") }));
  const child = spawn(process.execPath, ["dist/cli.js", "mcp"], { env: { ...process.env, HOME: root, USERPROFILE: root, REMME_CONFIG: join(root, "config.json"), REMME_DISABLE_EMBEDDING: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    const res = await call(child, 1, "memory_import_rollback", { importId: "test-123", confirm: false });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /confirm=true/);
  } finally { child.kill(); await closed; rmSync(root, { recursive: true, force: true }); }
});

// ============================================================
// MCP import: markdown sourceType via stdio
// ============================================================

test("MCP import: markdown sourceType works via stdio", async () => {
  const root = mkdtempSync(join(tmpdir(), "remme-md-mcp-"));
  const source = join(root, "notes");
  mkdirSync(join(source, "work"), { recursive: true });
  writeFileSync(join(source, "README.md"), "---\nimportance: 5\n---\n# Notes\nGeneric notes directory.");
  writeFileSync(join(source, "work", "task.md"), "---\nimportance: 7\n---\n# Task\nFinish the report.");
  writeFileSync(join(root, "config.json"), JSON.stringify({ dbPath: join(root, "memory.db"), memoryDir: join(root, "memory"), importsDir: join(root, "imports") }));
  const child = spawn(process.execPath, ["dist/cli.js", "mcp"], { env: { ...process.env, HOME: root, USERPROFILE: root, REMME_CONFIG: join(root, "config.json"), REMME_DISABLE_EMBEDDING: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    const importRes = await call(child, 1, "memory_import", { sourceType: "markdown", source, embedding: "skip" });
    const result = JSON.parse(importRes.result.content[0].text);
    assert.equal(result.status, "completed");
    assert.equal(result.sourceType, "markdown");
    assert.ok(result.chunks > 0);
    const search = await call(child, 2, "memory_search", { query: "report" });
    assert.ok(JSON.parse(search.result.content[0].text).results.length > 0);
  } finally { child.kill(); await closed; rmSync(root, { recursive: true, force: true }); }
});

// ============================================================
// MCP Plan 1 & Plan 2: orchestration metadata + short-term mailbox
// ============================================================

test("MCP Plan 1: orchestration env fallback and outcome/filesModified filtering", async () => {
  const root = mkdtempSync(join(tmpdir(), "remme-mcp-plan1-"));
  writeFileSync(join(root, "config.json"), JSON.stringify({ dbPath: join(root, "memory.db"), memoryDir: join(root, "memory"), importsDir: join(root, "imports") }));
  const child = spawn(process.execPath, ["dist/cli.js", "mcp"], {
    env: { ...process.env, HOME: root, USERPROFILE: root, REMME_CONFIG: join(root, "config.json"), REMME_DISABLE_EMBEDDING: "1", ORCA_RUN_ID: "run-orca-1", ORCA_TASK_ID: "task-orca-7" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    const w1 = JSON.parse((await call(child, 1, "memory_write", { content: "Migration passed cleanly", knowledgeType: "solution", outcome: "succeeded", filesModified: ["src/database.ts"], evidenceRef: "npm run verify" })).result.content[0].text);
    const meta = parseMarkdown(JSON.parse((await call(child, 2, "memory_read", { path: w1.path })).result.content[0].text).content).metadata;
    assert.equal(meta.runId, "run-orca-1");
    assert.equal(meta.taskId, "task-orca-7");
    assert.equal(meta.outcome, "succeeded");
    assert.deepEqual(meta.filesModified, ["src/database.ts"]);
    assert.equal(meta.evidenceRef, "npm run verify");

    const found = JSON.parse((await call(child, 3, "memory_search", { query: "Migration", runId: "run-orca-1", taskId: "task-orca-7", outcome: "succeeded" })).result.content[0].text);
    assert.equal(found.results.length, 1);
    assert.equal(found.results[0].runId, "run-orca-1");
    assert.equal(found.results[0].outcome, "succeeded");
    assert.deepEqual(found.results[0].filesModified, ["src/database.ts"]);

    const miss = JSON.parse((await call(child, 4, "memory_search", { query: "Migration", outcome: "failed" })).result.content[0].text);
    assert.equal(miss.results.length, 0);
  } finally { child.kill(); await closed; rmSync(root, { recursive: true, force: true }); }
});

test("MCP Plan 2: short-term agent_send/agent_check/agent_reply lifecycle never writes to memory/*.md", async () => {
  await withStore(async (request, child) => {
    // worker_done without outcome is rejected.
    const bad = await call(child, 901, "agent_send", { to: "devin", type: "worker_done", subject: "done", body: "finished" });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /outcome/);

    // Send a question from claude-code to devin.
    const sent = await request("agent_send", {
      from: "claude-code", to: "devin", type: "question",
      subject: "Need API decision", body: "REST or RPC?",
      project: "remme", runId: "run-99", taskId: "t-5", ttlMinutes: 60,
    });
    assert.equal(sent.status, "unread");
    assert.equal(sent.storage, "short-term");

    // Invariant: short-term mailbox messages NEVER pollute memory/*.md.
    assert.deepEqual((await request("memory_list", {})).files, []);

    // Peek leaves unread.
    const peeked = await request("agent_check", { to: "devin", peek: true });
    assert.equal(peeked.count, 1);
    assert.equal(peeked.mode, "peek");
    assert.equal(peeked.messages[0].status, "unread");

    // Deliver consumes from unread.
    const delivered = await request("agent_check", { to: "devin" });
    assert.equal(delivered.count, 1);
    assert.equal(delivered.mode, "delivered");
    assert.equal(delivered.messages[0].status, "delivered");
    assert.equal((await request("agent_check", { to: "devin" })).count, 0);

    // Reply auto-addresses claude (normalized from claude-code), inherits runId/taskId, and acks original.
    const reply = await request("agent_reply", {
      replyTo: sent.id, from: "devin", body: "Use RPC.",
      type: "worker_done", outcome: "succeeded", filesModified: ["src/rpc.ts"],
    });
    assert.equal(reply.to, "claude");
    assert.equal(reply.originalAcked, true);
    assert.equal(reply.storage, "short-term");

    // Claude receives the reply and acks in one step.
    const gotReply = await request("agent_check", { to: "claude-code", ack: true });
    assert.equal(gotReply.count, 1);
    assert.equal(gotReply.mode, "acked");
    assert.equal(gotReply.messages[0].replyTo, sent.id);
    assert.equal(gotReply.messages[0].runId, "run-99");
    assert.equal(gotReply.messages[0].taskId, "t-5");
    assert.equal(gotReply.messages[0].outcome, "succeeded");
    assert.deepEqual(gotReply.messages[0].filesModified, ["src/rpc.ts"]);

    // Broadcast @all mail is consumed per-recipient: devin's delivery must not
    // hide it from codex.
    const bc = await request("agent_send", { from: "claude", to: "@all", type: "status", subject: "CI done", body: "all green" });
    const devinAgain = await request("agent_check", { to: "devin" });
    assert.deepEqual(devinAgain.messages.map((m: { id: string }) => m.id), [bc.id]);
    const codexView = await request("agent_check", { to: "codex" });
    assert.deepEqual(codexView.messages.map((m: { id: string }) => m.id), [bc.id]);
    assert.equal((await request("agent_check", { to: "codex" })).count, 0);

    // Bare check (this server's agent is "unknown") sees only shared channels —
    // @all and project:<cwd basename> (the test cwd is the "remme" repo) — and
    // still consumes as its own "unknown" identity.
    const proj = await request("agent_send", { from: "codex", to: "project:remme", type: "handoff", subject: "proj", body: "p" });
    const bare = await request("agent_check", {});
    assert.deepEqual(bare.messages.map((m: { id: string }) => m.id), [bc.id, proj.id]);

    // runId filter ORs run-addressed and run-tagged mail within the view:
    // to:run:<id> is reachable through the filter even without a runId field,
    // and run-tagged direct mail matches through its metadata.
    const runMsg = await request("agent_send", { from: "codex", to: "run:run-100", type: "status", subject: "run mail", body: "r" });
    const tagged = await request("agent_send", { from: "codex", to: "devin", type: "status", subject: "run tagged", body: "x", runId: "run-98" });
    const inRun = await request("agent_check", { runId: "run-100", peek: true });
    assert.deepEqual(inRun.messages.map((m: { id: string }) => m.id), [runMsg.id]);
    const taggedHit = await request("agent_check", { to: "devin", runId: "run-98", peek: true });
    assert.deepEqual(taggedHit.messages.map((m: { id: string }) => m.id), [tagged.id]);

    // Still zero files in memory/.
    assert.deepEqual((await request("memory_list", {})).files, []);
  });
});

test("MCP identity: initialize clientInfo.name sets agent fallback and completes direct-mail consumption", async () => {
  const root = mkdtempSync(join(tmpdir(), "remme-mcp-ident-"));
  writeFileSync(join(root, "config.json"), JSON.stringify({ dbPath: join(root, "memory.db"), memoryDir: join(root, "memory"), importsDir: join(root, "imports") }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, REMME_CONFIG: join(root, "config.json"), REMME_DISABLE_EMBEDDING: "1" };
  delete env.REMME_AGENT;
  const child = spawn(process.execPath, ["dist/cli.js", "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    // Send initialize carrying clientInfo.name (Devin Desktop -> canonical "devin").
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", clientInfo: { name: "Devin Desktop", version: "1.0" } } }) + "\n");
    await new Promise((r) => setTimeout(r, 150));

    const written = JSON.parse((await call(child, 2, "memory_write", { content: "Identity provenance check" })).result.content[0].text);
    const read = JSON.parse((await call(child, 3, "memory_read", { path: written.path })).result.content[0].text);
    assert.equal(parseMarkdown(read.content).metadata.agent, "devin");

    // Direct mail to devin is visible via bare agent_check() and actually clears inbox-index.json.
    const sent = JSON.parse((await call(child, 4, "agent_send", { from: "claude", to: "devin", type: "handoff", subject: "Take over", body: "Ready" })).result.content[0].text);
    const checked = JSON.parse((await call(child, 5, "agent_check", {})).result.content[0].text);
    assert.equal(checked.count, 1);
    assert.equal(checked.messages[0].id, sent.id);
    assert.equal(checked.messages[0].status, "delivered");
    // Direct mail consumed by its addressee is removed from inbox-index.json.
    const index = JSON.parse(readFileSync(join(root, "inbox-index.json"), "utf8"));
    assert.equal(index.entries.length, 0);
  } finally { child.kill(); await closed; rmSync(root, { recursive: true, force: true }); }
});

test("MCP memory: search excludes obsolete and superseded by default unless requested", async () => {
  await withStore(async (request) => {
    const active = await request("memory_write", { content: "legacytoken active approach", status: "verified" });
    const old1 = await request("memory_write", { content: "legacytoken old obsolete approach", status: "obsolete" });
    const old2 = await request("memory_write", { content: "legacytoken superseded approach", status: "superseded" });

    const def = await request("memory_search", { query: "legacytoken" });
    assert.deepEqual(def.results.map((r: any) => r.path), [active.path]);

    const all = await request("memory_search", { query: "legacytoken", includeObsolete: true });
    assert.equal(all.results.length, 3);

    const onlyObs = await request("memory_search", { query: "legacytoken", status: "obsolete" });
    assert.deepEqual(onlyObs.results.map((r: any) => r.path), [old1.path]);

    // memory_list still returns all files regardless of status.
    const listed = await request("memory_list", {});
    assert.equal(listed.files.length, 3);
    assert.ok(listed.files.includes(old2.path));
  });
});

test("CLI status skips .bak backup and reindex refreshes warnings-index.json + inbox-index.json", () => {
  const root = mkdtempSync(join(tmpdir(), "remme-cli-ops-"));
  const cfgPath = join(root, "config.json");
  const dbPath = join(root, "memory.db");
  const memDir = join(root, "memory");
  mkdirSync(join(memDir, "2026-12"), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ dbPath, memoryDir: memDir, importsDir: join(root, "imports") }));
  writeFileSync(join(memDir, "2026-12", "pit.md"),
    '---\nimportance: 8\ntags: []\nknowledgeType: "pitfall"\nstatus: "verified"\ntriggerKeywords: ["boom"]\n---\n\nWatch out for boom\n');
  const env = { ...process.env, HOME: root, USERPROFILE: root, REMME_CONFIG: cfgPath };
  try {
    // First status creates memory.db, second status must NOT create memory.db.bak.
    assert.equal(spawnSync(process.execPath, ["dist/cli.js", "status"], { env, encoding: "utf8" }).status, 0);
    assert.equal(spawnSync(process.execPath, ["dist/cli.js", "status"], { env, encoding: "utf8" }).status, 0);
    assert.equal(existsSync(`${dbPath}.bak`), false);

    // reindex rebuilds both warnings-index.json and inbox-index.json.
    const rx = spawnSync(process.execPath, ["dist/cli.js", "reindex"], { env, encoding: "utf8" });
    assert.equal(rx.status, 0, rx.stderr);
    const warnings = JSON.parse(readFileSync(join(root, "warnings-index.json"), "utf8"));
    assert.equal(warnings.entries.length, 1);
    assert.equal(warnings.entries[0].triggers.keywords[0], "boom");
    const inbox = JSON.parse(readFileSync(join(root, "inbox-index.json"), "utf8"));
    assert.deepEqual(inbox.entries, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
