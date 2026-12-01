import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.ts";
import {
  canonicalAgent,
  formatInboxNotice,
  inboxIndexPath,
  matchInboxEntries,
  normalizeRecipient,
  projectNameOf,
  readInboxIndex,
  recipientMatches,
  refreshInboxIndex,
  type InboxSummary,
} from "../../src/mailbox.ts";

function makeConfig(root: string): Config {
  return {
    dbPath: join(root, "memory.db"),
    memoryDir: join(root, "memory"),
    importsDir: join(root, "imports"),
    embeddingModel: "test",
    vectorWeight: 0.7,
    textWeight: 0.3,
    maxResults: 6,
    minScore: 0.25,
    mmrEnabled: true,
    agent: "devin",
  };
}

function entry(over: Partial<InboxSummary> = {}): InboxSummary {
  return {
    id: "msg-1",
    fromAgent: "claude-code",
    toRecipient: "devin",
    msgType: "handoff",
    subject: "API ready",
    createdAt: "2026-11-30T10:00:00.000Z",
    expiresAt: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}

test("canonicalAgent & normalizeRecipient: aliases, prefixes and validation", () => {
  assert.equal(canonicalAgent("Claude-Code"), "claude");
  assert.equal(canonicalAgent("  Devin "), "devin");
  assert.equal(canonicalAgent("Devin Desktop"), "devin");
  assert.equal(canonicalAgent("antigravity-cli"), "antigravity");
  assert.equal(canonicalAgent("agy"), "antigravity");
  assert.equal(canonicalAgent("codex-cli"), "codex");
  assert.equal(normalizeRecipient("CLAUDE-CODE"), "claude");
  assert.equal(normalizeRecipient("@ALL"), "@all");
  assert.equal(normalizeRecipient("PROJECT:Remme"), "project:remme");
  // project: canonicalizes to the directory basename, matching projectNameOf.
  assert.equal(normalizeRecipient("project:a/B"), "project:b");
  assert.equal(normalizeRecipient("run:Run-42"), "run:Run-42");
  assert.throws(() => normalizeRecipient("   "), /non-empty/);
  assert.throws(() => normalizeRecipient("project: "), /empty/);
  assert.throws(() => normalizeRecipient("run:"), /empty/);
});

test("projectNameOf: strips trailing slashes and extracts basename", () => {
  assert.equal(projectNameOf("D:\\SOFT\\repository\\remme\\"), "remme");
  assert.equal(projectNameOf("/home/user/Remme/"), "remme");
  assert.equal(projectNameOf("remme"), "remme");
});

test("recipientMatches: handles direct agent, alias, @all, project:, run: and cross-project isolation", () => {
  const ctx = { platform: "devin", agent: "devin", cwd: "D:\\work\\remme", runId: "run-9" };
  assert.equal(recipientMatches(entry({ toRecipient: "devin" }), ctx), true);
  assert.equal(recipientMatches(entry({ toRecipient: "codex" }), ctx), false);
  assert.equal(recipientMatches(entry({ toRecipient: "claude" }), { ...ctx, platform: "claude-code", agent: "unknown" }), true);
  assert.equal(recipientMatches(entry({ toRecipient: "@all" }), ctx), true);
  assert.equal(recipientMatches(entry({ toRecipient: "project:remme" }), ctx), true);
  assert.equal(recipientMatches(entry({ toRecipient: "project:other" }), ctx), false);
  assert.equal(recipientMatches(entry({ toRecipient: "run:run-9" }), ctx), true);
  assert.equal(recipientMatches(entry({ toRecipient: "run:run-x" }), ctx), false);
  // Cross-project isolation: message scoped to another project never fires here.
  assert.equal(recipientMatches(entry({ toRecipient: "devin", project: "other-repo" }), ctx), false);
  assert.equal(recipientMatches(entry({ toRecipient: "@all", project: "remme" }), ctx), true);
});

test("refreshInboxIndex & readInboxIndex: persists valid entries, filters expired, fails open on corrupt JSON", () => {
  const root = mkdtempSync(join(tmpdir(), "remme-mailbox-"));
  try {
    const config = makeConfig(root);
    const now = Date.parse("2026-11-30T12:00:00.000Z");
    assert.deepEqual(readInboxIndex(config, now), []);
    refreshInboxIndex(config, [
      entry({ id: "live", expiresAt: "2026-11-30T13:00:00.000Z" }),
      entry({ id: "expired", expiresAt: "2026-11-30T11:00:00.000Z" }),
    ]);
    const raw = JSON.parse(readFileSync(inboxIndexPath(config), "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.entries.length, 2);
    assert.deepEqual(readInboxIndex(config, now).map((e) => e.id), ["live"]);

    writeFileSync(inboxIndexPath(config), "{corrupt", "utf8");
    assert.deepEqual(readInboxIndex(config, now), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("matchInboxEntries & formatInboxNotice: FIFO ordering, cap and compact summary", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const list = [
    entry({ id: "m3", createdAt: "2026-11-30T10:03:00.000Z", subject: "third" }),
    entry({ id: "m1", createdAt: "2026-11-30T10:01:00.000Z", subject: "first", taskId: "t-1", runId: "r-1" }),
    entry({ id: "m2", createdAt: "2026-11-30T10:02:00.000Z", subject: "second" }),
    entry({ id: "m0", createdAt: "2026-11-30T09:00:00.000Z", expiresAt: "2026-11-30T11:00:00.000Z" }),
  ];
  const matched = matchInboxEntries(list, { platform: "devin", cwd: "/repo/remme", nowMs: now }, 2);
  assert.deepEqual(matched.map((m) => m.id), ["m1", "m2"]);
  const text = formatInboxNotice(matched);
  assert.match(text, /2 unread agent messages/);
  assert.match(text, /\[handoff\] from claude-code \(task:t-1, run:r-1\): "first" — agent_check\(id="m1"\)/);
});

test("matchInboxEntries: deliveredTo hides broadcast mail already consumed by this agent", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const consumed = entry({ id: "bc", toRecipient: "@all", deliveredTo: ["devin", "claude"] });
  const pending = entry({ id: "bc2", toRecipient: "@all", deliveredTo: ["claude"] });
  // Devin already consumed bc — only bc2 remains. Codex sees both.
  assert.deepEqual(matchInboxEntries([consumed, pending], { platform: "devin", agent: "devin", cwd: "/repo/remme", nowMs: now }).map((m) => m.id), ["bc2"]);
  assert.deepEqual(matchInboxEntries([consumed, pending], { platform: "codex", agent: "codex", cwd: "/repo/remme", nowMs: now }).map((m) => m.id), ["bc", "bc2"]);
  // Unknown agent falls back to platform identity for deliveredTo filtering.
  assert.deepEqual(matchInboxEntries([consumed], { platform: "codex", agent: "unknown", cwd: "/repo/remme", nowMs: now }).map((m) => m.id), ["bc"]);
});
