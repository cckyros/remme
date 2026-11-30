# Spec: Multi-Agent Collaboration Protocol & Orchestration Metadata

> 状态：设计定稿并随本期合入（2026-11-30）。
> 适用仓库：`remme`（`D:\SOFT\repository\remme`）
> 参考原型：`stablyai/orca` 编排协议中的 `Run / Task / Dispatch` 上下文、强类型信箱（Typed Mail）、`Delivery/Ack` 消费语义与终端轻提示拉取模式。

---

## 1. 目标与硬边界

### 1.1 目标
在保持 `remme` **无常驻 daemon、单 SQLite + Markdown、跨平台轻量 Hook** 定位的前提下，同时落地两层互补能力：

1. **方案 1 — 长期记忆的编排上下文与结案证据**：为 `memory/*.md` 和 `memory_chunks` 增加可选的 `runId`、`taskId`、`outcome`、`filesModified`、`evidenceRef` 字段，使多 Agent 围绕同一任务沉淀的决策、坑与验证结论可按任务链路检索与审计。
2. **方案 2 — 无 Daemon 短时多 Agent 信箱**：提供独立的短时记忆通信层（`agent_messages` SQLite 表 + `inbox-index.json` 镜像 + `agent_send` / `agent_check` / `agent_reply` MCP 工具 + `hook.ts` prompt 轻提示），让并发运行的 Claude Code / Devin / Codex / Cursor / OpenCode / Antigravity 无需人工复制粘贴即可交接任务、问答和交付结案。

### 1.2 硬边界（Non-Goals & Invariants）
- **交流信息永不落 `memory/*.md`**：短时交流只存 SQLite `agent_messages` 与 `inbox-index.json`，带 TTL 自动过期清理；绝不自动写入 `memory/` 目录。只有 Agent/用户显式调用 `memory_write` 时，结论才沉淀为长期 Markdown 记忆。
- **`dist/hook.js` 零 SQLite / Embedding 依赖**：Hook 进程绝不导入 `better-sqlite3` 或 `@huggingface/transformers`，只读纯 JSON 缓存（`warnings-index.json`、`inbox-index.json`、`hook-state.json`），保持 ~50–100ms 冷启动与 100% fail-open。
- **不做进程调度与终端托管**：不实现 `worker-start`、PTY 托管、git worktree 创建或常驻唤醒 daemon。
- **不因未读消息阻塞工具执行**：信箱提醒仅在 `prompt`（`UserPromptSubmit` / `PreInvocation`）事件中以 `additionalContext` / `injectSteps` 注入轻提示，不进入 `pretool` 阻断链。
- **零新增 npm 运行时依赖**。

---

## 2. 数据模型与 SQLite Schema v4

### 2.1 方案 1：长期记忆 frontmatter & `memory_chunks` 扩展

Markdown YAML frontmatter 新增可选字段（仅在有值时序列化，完全向后兼容）：

```yaml
runId: "run-20261130-auth"
taskId: "task-jwt-refresh"
outcome: "succeeded" # "succeeded" | "failed"
filesModified: ["src/auth.ts", "tests/auth.test.ts"]
evidenceRef: "npm test (42 passed)"
```

SQLite `SCHEMA_VERSION` 从 `3` 升级到 `4`：
- `memory_chunks` 增量迁移新增 5 列：
  - `run_id TEXT`
  - `task_id TEXT`
  - `outcome TEXT`
  - `files_modified TEXT NOT NULL DEFAULT '[]'`
  - `evidence_ref TEXT`
- 新增组合索引：`CREATE INDEX IF NOT EXISTS idx_memory_orchestration ON memory_chunks(run_id, task_id, outcome)`

### 2.2 方案 2：短时交流表 `agent_messages`

```sql
CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  from_agent TEXT NOT NULL,
  to_recipient TEXT NOT NULL,
  msg_type TEXT NOT NULL,          -- "handoff" | "question" | "status" | "worker_done"
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread', -- "unread" | "delivered" | "acked"
  project TEXT,
  run_id TEXT,
  task_id TEXT,
  reply_to TEXT,
  outcome TEXT,                    -- "succeeded" | "failed" (required for worker_done)
  files_modified TEXT NOT NULL DEFAULT '[]',
  evidence_ref TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  acked_at TEXT,
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_agent_messages_inbox
  ON agent_messages(status, to_recipient, expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_messages_run
  ON agent_messages(run_id, task_id, created_at);

-- 按收件人的投递状态：广播消息（@all / project: / run:）对每个收件人各
-- 投递一次，而非先查者赢。agent_messages.status 只是聚合显示值，消费真源
-- 在本表（delivered / acked 均为 per-recipient）。
CREATE TABLE IF NOT EXISTS agent_message_deliveries (
  message_id TEXT NOT NULL,
  recipient TEXT NOT NULL,          -- canonical agent 名（"unknown" 为兜底）
  status TEXT NOT NULL,             -- "delivered" | "acked"
  delivered_at TEXT,
  acked_at TEXT,
  PRIMARY KEY (message_id, recipient),
  FOREIGN KEY (message_id) REFERENCES agent_messages(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS idx_agent_deliveries_recipient
  ON agent_message_deliveries(recipient, status);
```

行级 `status` 聚合规则（仅显示用）：**直邮**（普通 agent 名收件人）只跟随其**收件人本人**的 delivery 行（`delivered`→`delivered`、`acked`→`acked`，无行→`unread`）——`to:"*"` 全局巡检或他人 `id` 复读都不会把直邮翻成 `delivered` 而使其提前脱出 `inbox-index.json`；**广播**寻址（`@all`/`project:`/`run:`）任一投递存在即 `delivered`，成员集合开放故永不 `acked`。

状态流转（per-recipient）：
```text
agent_send ──▶ (该收件人无 delivery 行) ──▶ agent_check(peek=false, ack=false) ──▶ deliveries(consumer, delivered)
                  │                                                                     │
                  ├──▶ agent_check(ack=true) ───────────────────────────────────────────┼──▶ deliveries(consumer, acked)
                  └──▶ agent_reply(replyTo=id) / agent_check(ackIds) ──────────────────┘
任何状态下 expires_at <= now ──▶ 懒清理物理删除 (purgeExpiredMessages)
```

### 2.3 Hook 轻镜像 `~/.remme/inbox-index.json`

与 `~/.remme/warnings-index.json` 同构，仅保存**未读且未过期**消息的摘要，不含 `body` 全文：

```json
{
  "version": 1,
  "builtAt": "2026-11-30T10:00:00.000Z",
  "entries": [
    {
      "id": "msg-...",
      "fromAgent": "claude-code",
      "toRecipient": "devin",
      "msgType": "handoff",
      "subject": "Auth schema migrated",
      "project": "remme",
      "runId": "run-1",
      "taskId": "t-2",
      "createdAt": "2026-11-30T09:58:00.000Z",
      "expiresAt": "2026-12-01T09:58:00.000Z",
      "deliveredTo": ["devin"]   // 可选：广播消息已被哪些收件人消费（供 hook 隐藏本 agent 已读项）
    }
  ]
}
```

---

## 3. 模块与函数级设计

### 3.1 `src/chunker.ts`

```ts
export type Outcome = "succeeded" | "failed";

export interface MemoryMetadata {
  // ...既有字段保持不变
  runId?: string;
  taskId?: string;
  outcome?: Outcome;
  filesModified?: string[];
  evidenceRef?: string;
}
```

- **`parseMarkdown(source: string, fallbackAgent = "unknown"): { metadata: MemoryMetadata; body: string }`**
  - 读取 `runId = get("runId")`, `taskId = get("taskId")`, `evidenceRef = get("evidenceRef")`。
  - 读取 `rawOutcome = get("outcome")`，仅当值为 `"succeeded"` 或 `"failed"` 时写入 `outcome`。
  - 读取 `filesModified = list("filesModified")`，非空时写入 `metadata.filesModified`。
- **`renderMarkdown(content: string, metadata: Partial<MemoryMetadata>, agent: string): string`**
  - 在现有字段之后，按需输出 `runId`、`taskId`、`outcome`、`evidenceRef`（非空字符串经 `encode` JSON 序列化防注入）与 `filesModified`（非空数组经 `encode` 序列化）。

### 3.2 `src/mailbox.ts`（新建，纯 Node FS/JSON，零 SQLite 依赖）

供 `src/hook.ts` 与 `src/tools.ts` 共同复用：

```ts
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
}

export interface InboxMatchContext {
  platform: string;
  agent?: string;
  cwd: string;
  runId?: string;
  taskId?: string;
  nowMs?: number;
}
```

导出函数清单：
1. **`canonicalAgent(name: string): string`**
   - 去除首尾空白并转小写；将 `"claude-code"` 归并为 `"claude"`，其余返回规范小写串，用于跨工具寻址等价匹配。
2. **`normalizeRecipient(value: string): string`**
   - 校验非空字符串；`@all` 统一小写；`project:<x>` 规范化为 `project:` + `projectNameOf(x)`（项目身份即目录 basename，`project:a/b` ≡ `project:b`）；`run:<id>` 前缀小写、值保留原大小写并 trim；其余走 `canonicalAgent(value)`。
3. **`projectNameOf(cwd: string): string`**
   - 返回 `basename(cwd.replace(/[\\/]+$/, ""))` 的小写名称，用于项目作用域匹配。
4. **`recipientMatches(entry: Pick<InboxSummary, "toRecipient" | "project" | "runId">, ctx: InboxMatchContext): boolean`**
   - 若 `entry.project` 非空且 `ctx.cwd` 能解析出项目名，二者小写不相等时返回 `false`（防止跨项目串台）。
   - `to === "@all"` → `true`。
   - `to.startsWith("project:")` → `projectNameOf(ctx.cwd) === to.slice(8).toLowerCase()`。
   - `to.startsWith("run:")` → `Boolean(ctx.runId) && ctx.runId === to.slice(4)`。
   - 否则比较 `canonicalAgent(to)` 是否匹配 `canonicalAgent(ctx.platform)` 或（非 `"unknown"` 时的）`canonicalAgent(ctx.agent)`。
5. **`inboxIndexPath(config: Config): string`**
   - 返回 `join(dirname(config.memoryDir), "inbox-index.json")`。
6. **`refreshInboxIndex(config: Config, entries: InboxSummary[]): void`**
   - 原子写 `{ version: 1, builtAt, entries }` 到 `inboxIndexPath(config)`（临时文件 + `renameSync`）；任何 FS 错误静默忽略（缓存不破坏主流程）。
7. **`readInboxIndex(config: Config, nowMs = Date.now()): InboxSummary[]`**
   - 读并解析 `inboxIndexPath(config)`，过滤掉 `Date.parse(e.expiresAt) <= nowMs` 或结构非法的条目；文件不存在/损坏返回 `[]`。
8. **`matchInboxEntries(entries: InboxSummary[], ctx: InboxMatchContext, limit = MAX_INBOX_NOTIFICATIONS): InboxSummary[]`**
   - 过滤未过期、`deliveredTo` 不含本消费者（`canonicalAgent(ctx.agent)`，`agent` 为 `"unknown"` 时退化为 `canonicalAgent(ctx.platform)`）且满足 `recipientMatches(entry, ctx)` 的条目，按 `createdAt` 升序（FIFO）取前 `limit` 条。
9. **`formatInboxNotice(entries: InboxSummary[]): string`**
   - 格式化紧凑提示，仅含消息类型、发件人、可选 `taskId`/`runId`、截断至 100 字符的 `subject` 与拉取指令：
     ```text
     remme: 1 unread agent message:
     - [handoff] from claude (task:t-1): "API schema ready" — agent_check(id="msg-...")
     ```

### 3.3 `src/database.ts`

新增类型：
```ts
export interface CheckMessagesOptions {
  recipients?: string[] | "*"; // 规范化后的寻址集合；"*"/缺省 = 不加寻址过滤
  consumer?: string;           // 记录到 deliveries 的消费者身份，默认 "unknown"
  id?: string;
  project?: string;
  runId?: string;
  taskId?: string;
  msgType?: MessageType;
  includeDelivered?: boolean;
  peek?: boolean;
  ack?: boolean;
  limit?: number;
  nowIso?: string;
}
```

变更与新增方法：
1. **`migrate()`**：为已有 `memory_chunks` 补充 `run_id`, `task_id`, `outcome`, `files_modified`, `evidence_ref` 5 列。
2. **`createTables()`**：创建包含 5 列的 `memory_chunks`、`idx_memory_orchestration`、STRICT 表 `agent_messages` + `agent_message_deliveries` 及各自索引。
3. **`indexFile(absPath)` / `insertChunk(path, chunk, hash, embedding)`**：持久化与更新 `run_id`, `task_id`, `outcome`, `files_modified`, `evidence_ref`。
4. **`filterSql(filters)`**：增加 `runId → c.run_id = ?`、`taskId → c.task_id = ?`、`outcome → c.outcome = ?`、`filesModified → EXISTS(json_each(c.files_modified) replace(value,'\\','/') = replace(?,'\\','/'))`（路径分隔符规范化，`\` 与 `/` 等价）、`evidenceRef → c.evidence_ref = ?`。
5. **`purgeExpiredMessages(nowIso = new Date().toISOString()): number`**：删除 `expires_at <= ?` 的行并返回删除数。
6. **`insertMessage(input: Omit<AgentMessage, "status" | "deliveredAt" | "ackedAt">): AgentMessage`**：`IMMEDIATE` 事务内先 purge 过期再插入 `status='unread'`。
7. **`getMessage(id: string, nowIso = new Date().toISOString()): AgentMessage | undefined`**：查询未过期单条消息。
8. **`checkMessages(options: CheckMessagesOptions = {}): AgentMessage[]`**：
   - `IMMEDIATE` 事务内先 `purgeExpiredMessages(nowIso)`。
   - 基础条件 `expires_at > ?`；`id` 提供时**有意绕过**寻址与投递门控（hook 提示里的 `agent_check(id="…")` 必须能复读已投递消息）。
   - 否则：`recipients` 非 `"*"` 时要求 `to_recipient IN (recipients)`；投递门控为 `NOT EXISTS deliveries(recipient=consumer)`；`includeDelivered` 放宽为 `NOT EXISTS deliveries(recipient=consumer AND status='acked')`——即未投递过或已投递未签收的消息仍可见，仅排除已签收的——**广播消息按收件人各消费一次**。
   - 寻址型过滤器与元数据双写 OR：`project` → `(lower(project)=lower(?) OR to_recipient='project:'+projectNameOf(?))`；`runId` → `(run_id=? OR to_recipient='run:'+?)`；`taskId` → `task_id=?`；`msgType` → `msg_type=?`。
   - 按 `created_at ASC, id ASC` 排序并应用 `boundedLimit(limit, 10)`。
   - 若 `peek !== true`：对每条命中 UPSERT `deliveries(consumer, ack?'acked':'delivered')`（冲突时不降级 `acked`、保留最早 `delivered_at`/`acked_at`），随后 `refreshMessageAggregate` 更新行级 `status`；返回项的 `status`/`deliveredAt`/`ackedAt` 取自 UPSERT `RETURNING` 的该 consumer delivery 行——复读已签收消息返回 `acked` 而非重新标记。
9. **`refreshMessageAggregate(id, nowIso)`**（private）：广播寻址（`to_recipient` 以 `@` 开头或含 `:`）任一 delivery 存在 → `delivered`，否则 `unread`；直邮仅取其 `to_recipient` 本人的 delivery 状态（无行 → `unread`）——他人读取不影响直邮行级状态。
10. **`ackMessages(ids: string[], nowIso = new Date().toISOString(), consumer = "unknown"): number`**：事务内对未过期 IDs UPSERT `deliveries(consumer,'acked')` 并刷新聚合状态，返回实际 ack 条数。
11. **`listActiveInboxSummaries(nowIso = new Date().toISOString(), limit = 200): InboxSummary[]`**：`expires_at > ? AND status != 'acked' AND (status='unread' OR to_recipient LIKE '%:%' OR to_recipient LIKE '@%')`——直邮一经投递即出索引，广播消息保留并附带 `deliveredTo`（第二查询聚合 deliveries），供 `refreshInboxIndex` 使用。
12. **`countUnreadMessages(consumer = "unknown", alsoTo: string[] = [], nowIso = new Date().toISOString(), cwdProject?: string): number`**：统计 `to_recipient IN (consumer, '@all', ...alsoTo)` 且 `consumer` 尚无 delivery 行的未过期消息数，供 `remme status` 使用；`cwdProject` 提供时附加 `(m.project IS NULL OR m.project='' OR lower(m.project)=lower(projectNameOf(cwdProject)))`，排除标记给其他项目的消息。

### 3.4 `src/tools.ts` & `src/mcp-runtime.ts`

1. **`resolveOrchestrationEnv(env = process.env): { runId?: string; taskId?: string }`**
   - `runId = nonEmpty(env.REMME_RUN_ID) ?? nonEmpty(env.ORCA_RUN_ID)`
   - `taskId = nonEmpty(env.REMME_TASK_ID) ?? nonEmpty(env.ORCA_TASK_ID)`
2. **`metadataChanges(args)` / `searchFilters(args)`**
   - 校验并提取 `runId`, `taskId`, `outcome`（仅 `"succeeded" | "failed"`）, `filesModified`（`string[]`）, `evidenceRef`。
3. **`memoryWrite(args)`**
   - 合并 `resolveOrchestrationEnv()` 作为 `runId`/`taskId` 默认值（显式参数优先）。
4. **`memorySearch(args)`**
   - 在返回的每个 `SearchItem` 中附带存在的 `runId`、`taskId`、`outcome`、`filesModified`、`evidenceRef`。
5. **`agentSend(args: Record<string, unknown>): Promise<unknown>`**
   - 必填：`to`、`type`（须在 `MESSAGE_TYPES` 中）、`subject`、`body`。
   - 当 `type === "worker_done"` 且未提供 `outcome` 时抛出明确校验错误（`worker_done requires outcome ("succeeded" | "failed")`）。
   - `ttlMinutes` 默认 `1440`，须为 `[1, 10080]` 整数。
   - `from` 默认 `config.agent`；`runId`/`taskId` 支持 `resolveOrchestrationEnv()` 兜底。
   - 写入 `db.insertMessage(...)` 并调用 `refreshInboxIndex(config, db.listActiveInboxSummaries())`；**不触碰 `config.memoryDir`**。
   - 返回 `{ id, status: "unread", from, to, type, expiresAt, storage: "short-term" }`。
6. **`agentCheck(args: Record<string, unknown>): Promise<unknown>`**
   - 可选：`to`、`id`、`project`、`runId`、`taskId`、`type`、`peek`（默认 `false`）、`ack`（默认 `false`）、`ackIds`（`string[]`）、`includeDelivered`（默认 `false`）、`limit`（默认 `10`，上限 `100`）。
   - **消费者身份 `consumer`**：显式 `to` 为普通 agent 名时代理该身份消费（查 devin 的信 = 以 devin 身份消费）；其余情况为 `canonicalAgent(config.agent)`，`config.agent === "unknown"` 时退化为 `"unknown"`（多个 unknown 共享消费身份，属已知边界）。
   - **寻址集合 `recipients`**：`to === "*"` → 不过滤（仍按 `consumer` 记投递）；显式 `to` 为频道寻址（`@all` 或含 `:`）→ `[normalizeRecipient(to)]`（不混入无关 `@all` 广播）；显式 `to` 为普通 agent 名 → `[normalizeRecipient(to), "@all"]`；缺省 `to` → `{@all, config.agent（非 unknown 时）, project:<cwd basename>, run:<env runId>, run:<runId 参数>, project:<project 参数>}`——与 hook 的 `recipientMatches` 视图一致，unknown agent 只能读到共享频道，永不产生无过滤跨 agent 直邮泄露。
   - 先处理 `ackIds`（记为 `consumer` 的 `acked` delivery）再执行 `db.checkMessages(...)`；**非 `peek` 或 `acked > 0` 时**刷新 `inbox-index.json`（peek 不消费不刷新）。
   - 返回 `{ messages, count, acked, mode: peek ? "peek" : (ack ? "acked" : "delivered") }`。
7. **`agentReply(args: Record<string, unknown>): Promise<unknown>`**
   - 必填：`replyTo`、`body`。
   - 查 `db.getMessage(replyTo)`，不存在或已过期则抛 `original message not found or expired`。
   - `type` 默认 `"status"`；`subject` 默认 `original.subject.startsWith("Re: ") ? original.subject : "Re: " + original.subject`；`to = normalizeRecipient(original.fromAgent)`；自动继承 `original.project`、`original.runId`、`original.taskId`。
   - 插入回复消息并将原消息 `ackMessages([replyTo])`，刷新 `inbox-index.json`。
   - 返回 `{ id, replyTo, from, to, type, status: "unread", originalAcked: true, expiresAt, storage: "short-term" }`。
8. **`src/mcp-runtime.ts`**：注册 `agent_send`、`agent_check`、`agent_reply` 三个工具，并在 `memory_search` / `memory_write` / `memory_update` / `memory_list` 的 JSON Schema 中暴露 `runId`、`taskId`、`outcome`、`filesModified`、`evidenceRef`（`memory_write`/`memory_update` 为写入字段；`memory_search`/`memory_list` 为真实过滤器：`filesModified` 单值匹配 `files_modified` JSON 数组元素、`evidenceRef` 精确匹配）。

### 3.5 `src/triggers.ts` & `src/hook.ts`

- **`src/triggers.ts`**：
  - `SessionState` 新增可选字段 `mail?: string[]`（默认 `[]`，向后兼容已有 `hook-state.json`）。
- **`src/hook.ts`**：
  - 仅在 `event === "prompt"` 且 `platform !== "cursor"` 时额外执行信箱检查：
    1. `const inbox = readInboxIndex(config);`
    2. `const mailSeen = new Set(session.mail ?? []);`
    3. `const mailHits = matchInboxEntries(inbox, { platform, agent: config.agent, cwd, runId, taskId }).filter((m) => !mailSeen.has(m.id));`
    4. 若存在 `warningHits` 或 `mailHits`：拼合非空块并调用一次 `additionalContext(...)`，更新 `session.ctx` / `session.mail` 后 `saveHookState`。
    5. 若均为空：调用 `noop(platform, event)`。
  - `pretool` 与 `posttool` 分支保持 100% 原行为。

---

## 4. 验证与测试矩阵

| 层级 | 测试文件 | 覆盖点 |
|---|---|---|
| Unit | `tests/unit/chunker.test.ts` | `runId`/`taskId`/`outcome`/`filesModified`/`evidenceRef` 的 `parseMarkdown`/`renderMarkdown` 往返、非法 `outcome` 忽略、防 frontmatter 注入 |
| Unit | `tests/unit/database.test.ts` | Schema v3→v4 迁移、`runId`/`taskId`/`outcome` 过滤、`agent_messages` 插入/FIFO 拉取/peek/ack/TTL 过期清理；**广播按收件人各消费一次**（deliveredTo 聚合、直邮/广播行级状态分野、per-consumer 未读计数）；`run:`/`project:` 寻址经上下文过滤器可达 |
| Unit | `tests/unit/mailbox.test.ts`（新建） | `canonicalAgent`、`normalizeRecipient`（含 `project:` basename 规范化）、`recipientMatches`（含 `@all`、`project:`、`run:`、跨项目隔离、别名匹配）、`matchInboxEntries` 的 `deliveredTo` 隐藏、`refreshInboxIndex`/`readInboxIndex`（含过期过滤、坏 JSON fail-open）、`formatInboxNotice` |
| Component | `tests/component/mcp.test.ts` | stdio 端到端：`memory_write` 环境变量兜底与 `runId`/`taskId`/`outcome` 过滤；`agent_send`→`agent_check(peek)`→`agent_check(delivered)`→`agent_reply(auto-ack)`→`agent_check(ackIds)`；`@all` 广播 devin 消费后 codex 仍可见；unknown agent 裸查仅见共享频道；`run:` 寻址经 `runId` 过滤 OR 命中；确认 `memory/` 目录零新增文件；`worker_done` 校验 |
| Component | `tests/component/hook.test.ts` | Claude / Devin / Codex / Antigravity 在 `prompt` 事件收到未读信箱提示且同 session 去重；与 pitfall warning 合并输出；`pretool` 不受未读消息阻塞；Cursor `prompt` 静默；`dist/hook.js` 不含 `better-sqlite3`/`@huggingface/transformers` |
| Full Gate | `npm run verify` | `build` + `tsc --noEmit` + 全量测试 0 失败 |
