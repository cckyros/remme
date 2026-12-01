// Short-term multi-agent mailbox helpers and hook index (pure Node FS/JSON,
// never imports better-sqlite3 or transformers so dist/hook.js stays fast).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Config } from "./config.ts";

export type MessageType = "handoff" | "question" | "status" | "worker_done";
export type MessageStatus = "unread" | "delivered" | "acked";
export type MessageOutcome = "succeeded" | "failed";

export const MESSAGE_TYPES: readonly MessageType[] = ["handoff", "question", "status", "worker_done"];
export const DEFAULT_TTL_MINUTES = 1440; // 24 hours
export const MAX_TTL_MINUTES = 10080;    // 7 days
export const MAX_INBOX_NOTIFICATIONS = 3;

export interface AgentMessage {
  id: string;
  fromAgent: string;
  toRecipient: string;
  msgType: MessageType;
  subject: string;
  body: string;
  status: MessageStatus;
  project?: string;
  runId?: string;
  taskId?: string;
  replyTo?: string;
  outcome?: MessageOutcome;
  filesModified: string[];
  evidenceRef?: string;
  createdAt: string;
  deliveredAt?: string;
  ackedAt?: string;
  expiresAt: string;
}

export interface InboxSummary {
  id: string;
  fromAgent: string;
  toRecipient: string;
  msgType: MessageType;
  subject: string;
  project?: string;
  runId?: string;
  taskId?: string;
  createdAt: string;
  expiresAt: string;
  deliveredTo?: string[];
}

export interface InboxIndexFile {
  version: 1;
  builtAt: string;
  entries: InboxSummary[];
}

export interface InboxMatchContext {
  platform: string;
  agent?: string;
  cwd: string;
  runId?: string;
  taskId?: string;
  nowMs?: number;
}

const AGENT_ALIASES: Record<string, string> = {
  "claude-code": "claude",
  "claude code": "claude",
  "antigravity-cli": "antigravity",
  "antigravity-ide": "antigravity",
  "google-antigravity": "antigravity",
  "agy": "antigravity",
  "devin-cli": "devin",
  "devin-desktop": "devin",
  "devin desktop": "devin",
  "codex-cli": "codex",
  "openai-codex": "codex",
  "cursor-agent": "cursor",
  "opencode-cli": "opencode",
};

export function canonicalAgent(name: string): string {
  const cleaned = name.trim().toLowerCase();
  return AGENT_ALIASES[cleaned] ?? cleaned;
}

export function normalizeRecipient(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("to must be a non-empty string");
  const lower = trimmed.toLowerCase();
  if (lower === "@all") return "@all";
  if (lower.startsWith("project:")) {
    // Project identity is the directory basename — "project:a/b" == "project:b".
    const proj = projectNameOf(trimmed.slice(8));
    if (!proj) throw new Error("project recipient must not be empty");
    return `project:${proj}`;
  }
  if (lower.startsWith("run:")) {
    const run = trimmed.slice(4).trim();
    if (!run) throw new Error("run recipient must not be empty");
    return `run:${run}`;
  }
  return canonicalAgent(trimmed);
}

export function projectNameOf(cwdOrName: string): string {
  const trimmed = cwdOrName.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  return basename(trimmed).toLowerCase();
}

export function recipientMatches(
  entry: Pick<InboxSummary, "toRecipient" | "project" | "runId">,
  ctx: InboxMatchContext,
): boolean {
  const cwdProject = projectNameOf(ctx.cwd);
  if (entry.project && cwdProject && projectNameOf(entry.project) !== cwdProject) {
    return false;
  }
  const to = entry.toRecipient;
  if (to === "@all") return true;
  if (to.startsWith("project:")) {
    return Boolean(cwdProject) && cwdProject === projectNameOf(to.slice(8));
  }
  if (to.startsWith("run:")) {
    return Boolean(ctx.runId) && ctx.runId === to.slice(4);
  }
  const target = canonicalAgent(to);
  if (canonicalAgent(ctx.platform) === target) return true;
  if (ctx.agent && ctx.agent !== "unknown" && canonicalAgent(ctx.agent) === target) return true;
  return false;
}

export function inboxIndexPath(config: Config): string {
  return join(dirname(config.memoryDir), "inbox-index.json");
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), "utf8");
  renameSync(tmp, file);
}

export function refreshInboxIndex(config: Config, entries: InboxSummary[]): void {
  try {
    const payload: InboxIndexFile = {
      version: 1,
      builtAt: new Date().toISOString(),
      entries,
    };
    atomicWriteJson(inboxIndexPath(config), payload);
  } catch { /* index is a cache — never break mailbox writes */ }
}

export function readInboxIndex(config: Config, nowMs = Date.now()): InboxSummary[] {
  const file = inboxIndexPath(config);
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as Partial<InboxIndexFile>;
    if (!Array.isArray(data.entries)) return [];
    return data.entries.filter((e): e is InboxSummary =>
      Boolean(e && typeof e.id === "string" && typeof e.toRecipient === "string" && typeof e.expiresAt === "string") &&
      Date.parse(e.expiresAt) > nowMs,
    );
  } catch {
    return [];
  }
}

export function matchInboxEntries(
  entries: InboxSummary[],
  ctx: InboxMatchContext,
  limit = MAX_INBOX_NOTIFICATIONS,
): InboxSummary[] {
  const nowMs = ctx.nowMs ?? Date.now();
  const consumer = canonicalAgent(ctx.agent && ctx.agent !== "unknown" ? ctx.agent : ctx.platform);
  return entries
    .filter((e) => Date.parse(e.expiresAt) > nowMs && !e.deliveredTo?.includes(consumer) && recipientMatches(e, ctx))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, Math.max(0, limit));
}

export function formatInboxNotice(entries: InboxSummary[]): string {
  const lines = entries.map((e) => {
    const scope = [e.taskId ? `task:${e.taskId}` : "", e.runId ? `run:${e.runId}` : ""].filter(Boolean).join(", ");
    const tag = scope ? ` (${scope})` : "";
    const subject = e.subject.replace(/\s+/g, " ").trim().slice(0, 100);
    return `- [${e.msgType}] from ${e.fromAgent}${tag}: "${subject}" — agent_check(id="${e.id}")`;
  });
  return `remme: ${entries.length} unread agent ${entries.length === 1 ? "message" : "messages"}:\n${lines.join("\n")}`;
}
