# remme

**Your agents forget everything. remme is the memory they share.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node ≥22.18](https://img.shields.io/badge/node-%3E%3D22.18-339933)](package.json)
[![Agent targets: 23](https://img.shields.io/badge/agent%20targets-23-informational)](#platform-support)

**English** | [简体中文](README.zh-CN.md)

[Install](#install) · [How it works](#how-it-works) · [Platforms](#platform-support) · [Memory rules](#memory-rules) · [MCP tools](#mcp-tools)

> Status: pre-alpha. The MCP server works and is covered by stdio tests. The installer's main config formats are covered by component tests; live runs inside each client are not verified for every target.

## Why remme

Every new session, your agent wakes up with nothing. The bug you fixed together last week, the design decision you argued about, the pitfall you discovered the hard way: gone. So you re-explain, it re-learns, and you both do the same work twice.

And if you use more than one agent, each keeps its own silo, or keeps nothing at all.

remme keeps **one shared memory on your machine**, in a format you own: plain Markdown files you can read, edit, diff, and commit. Your agents search it before they start work and write back what is worth keeping. Context you build in Claude Code is there when you open Codex, Cursor, or Devin.

## How it works

Three layers, each replaceable:

| Layer | What it is | Why |
|-------|-----------|-----|
| **Markdown** | One `.md` file per memory, YAML frontmatter for metadata | Source of truth. Human-readable, git-friendly, survives any tool |
| **SQLite** | FTS5 keyword index + optional local embeddings (sqlite-vec / Transformers.js) | Rebuildable search index. Delete it and `reindex` rebuilds it from the Markdown |
| **MCP** | One stdio server exposing 14 tools | The same memory plugs into 23 agent clients |

Alongside durable memory sits a **short-term mailbox**: `agent_messages` rows in SQLite plus an `inbox-index.json` mirror let concurrent agents hand off work and ask each other questions. Messages expire by TTL and are never written to `memory/*.md` — only outcomes worth keeping become memories.

A memory file looks like this:

```markdown
---
importance: 7
tags: ["sqlite", "better-sqlite3"]
knowledgeType: "pitfall"
status: "verified"
project: "my-app"
agent: "claude"
entities: ["better-sqlite3"]
---

better-sqlite3 runs every statement synchronously on the main thread.
Wrap migrations in db.transaction(...).immediate(): a failed CREATE once
left this project's index half-built. Verify schema_version before serving.
```

And `memory_search` returns ranked, filterable results:

```json
{
  "results": [
    {
      "path": "2026-09/2026-09-04T10-19-29-675Z-9or6p.md",
      "snippet": "better-sqlite3 runs every statement synchronously…",
      "score": 0.82,
      "vectorScore": 0.77,
      "textScore": 0.90,
      "importance": 7,
      "tags": ["sqlite", "better-sqlite3"],
      "status": "verified",
      "knowledgeType": "pitfall",
      "project": "my-app",
      "agent": "claude",
      "runId": "run-2026-11-a4f2",
      "outcome": "succeeded"
    }
  ],
  "mode": "hybrid",
  "total": 3
}
```

Scores blend keyword and vector matches, weighted by importance, filtered by project, agent, tags, status, knowledge type, entity, date range, or orchestration fields (`runId`, `taskId`, `outcome`, `filesModified`, `evidenceRef`) for memories written inside a multi-agent run.

## Install

> Do not run `npx remme`. The npm registry name `remme` belongs to an unrelated project. Install from this repository.

### Option 1: Manual

```bash
git clone https://github.com/cckyros/remme.git
cd remme
npm install
npm run build
node dist/cli.js targets          # see all 23 targets
node dist/cli.js install --target claude,codex --dir /path/to/your/project --dry-run
node dist/cli.js install --target claude,codex --dir /path/to/your/project
```

`install` writes absolute `node` + `dist/cli.js` entries, so the clone must stay where it is. Re-running install is idempotent; `uninstall --target <id>` removes only what remme wrote.

Antigravity supports both scopes and both generations: at `--scope project` it writes `.agents/mcp_config.json`, `.agents/skills/remme/SKILL.md`, and optional `.agents/hooks.json`. At `--scope global`, when the `agy` CLI (on `PATH` or `~/.gemini/bin/agy`) or `~/.gemini/config/plugins` is present, remme installs as a **native plugin** at `~/.gemini/config/plugins/remme` — one bundle carrying the skill, `rules/AGENTS.md`, the MCP server (both `mcp.json` spec and `mcp_config.json` native forms), and optional `hooks.json` — and migrates legacy `mcp_config.json`/`hooks.json`/global skill entries out of `~/.gemini/config` (with `.bak` backups). Manage it afterwards with `agy plugin list|disable|enable|uninstall`. On older Antigravity versions without the plugin loader, remme writes `~/.gemini/config/mcp_config.json`, `~/.gemini/config/skills/remme/SKILL.md`, and optional `hooks.json` directly.

### Option 2: AI install

Paste this into your AI coding agent (Claude Code, Codex, Cursor, Devin, ...):

```text
Install remme from https://github.com/cckyros/remme on this machine.
1. Clone the repository, then run `npm install` and `npm run build` inside it.
2. Run `node dist/cli.js targets` and show me the list.
3. Detect which agent I am running as. Ask me which agents to install into,
   whether to use project scope (--dir <project>) or global scope (--scope global),
   and whether to add pitfall-warning hooks (--hooks; supported for claude, devin,
   cursor, codex, opencode and antigravity).
4. Run `node dist/cli.js install --target <ids> [--scope global | --dir <project>] [--hooks] --dry-run`,
   show me the planned changes, and only run it without --dry-run after I confirm.
   The installer wires per-agent identity (REMME_AGENT) automatically.
5. Verify with `node dist/cli.js status`, remind me to restart this agent so the
   MCP server loads, then tell me what changed and how to uninstall.
Never store secrets in memories.
```

### Option 3: Ask AI

Not sure whether your agent is supported? Ask an AI assistant with the repository as context:

```text
Read https://github.com/cckyros/remme (README.md and docs/PLATFORM-ADAPTATION.md).
Tell me whether my agent (<name your agent>) is in the supported list, what the installer
does for it (automatic or manual), and the exact command to run.
```

### MCP client config (manual)

Any stdio MCP client can run remme directly:

```json
{
  "mcpServers": {
    "remme": {
      "command": "node",
      "args": ["/absolute/path/to/remme/dist/cli.js", "mcp"]
    }
  }
}
```

## Platform support

`node dist/cli.js targets` prints the same list. **Automatic** means the installer writes the documented config file or copies the skill. **CLI** means it runs the client's own plugin command when that CLI is on `PATH`, otherwise it prints the steps. **Manual** means guidance only.

| ID | Agent | Kind | Scope | What install does |
|----|-------|------|-------|-------------------|
| `claude` | Claude Code | native | project / global | Automatic: `mcpServers.remme` in `settings.json` + skill |
| `codex` | Codex | native | project / global | Automatic: `[mcp_servers."remme"]` block in `config.toml`, rules block in `AGENTS.md`, skill, `supports_search_tool` fix |
| `opencode` | OpenCode | native | project / global | Automatic: `mcp.remme` in `opencode.json` + shared skill |
| `qwen` | Qwen Code | native | project / global | Automatic: `mcpServers.remme` in `.qwen/settings.json` + skill |
| `reasonix` | Reasonix | native | project / global | Automatic: `.mcp.json` entry (project) or managed `[[plugins]]` block (global) + shared skill |
| `kilo` | Kilo Code | native | project / global | Automatic: `mcp.remme` in `kilo.json` + shared skill |
| `workbuddy` | WorkBuddy | native | project / global | Automatic: `.mcp.json` entry + skill |
| `devin` | Devin | native | project / global | Automatic: `mcpServers.remme` in `mcp_config.json` + shared skill |
| `antigravity` | Antigravity | native | project / global | Automatic: `.agents/mcp_config.json` + skill (project) or native plugin at `~/.gemini/config/plugins/remme` / legacy `~/.gemini/config` (global) |
| `trae` | Trae | skill | project | Skill copied; MCP added by hand in the IDE |
| `pi` | pi | skill | project | Shared skill; MCP only when an MCP adapter extension is present |
| `omp` | Oh My Pi | skill | project | Shared skill; MCP by hand |
| `dsh` | dsh | skill | project | Shared skill; MCP by hand |
| `copilot` | GitHub Copilot | plugin | global | CLI: `copilot plugin install <plugin dir>`, otherwise steps |
| `cursor` | Cursor | plugin | global | Automatic: copies the plugin dir to `~/.cursor/plugins/local/remme` when Cursor is installed |
| `kiro` | Kiro | plugin | global | Manual: import the plugin dir as a power |
| `openclaw` | OpenClaw | plugin | global | Manual: no native bundle shipped yet |
| `hermes` | Hermes | plugin | global | CLI: `hermes plugin install <plugin dir>`, otherwise steps |
| `vscode` | VS Code | plugin | global | Automatic: `chat.pluginLocations` in user settings |
| `chatgpt-codex` | ChatGPT & Codex | plugin | global | Marketplace shim + `codex plugin` commands when the codex CLI exists |
| `grok` | Grok Bot | plugin | global | CLI: `grok plugin install <plugin dir> --trust`, otherwise steps |
| `nanoclaw` | NanoClaw | plugin | global | Template copy + `ncl groups create` when `ncl` exists |
| `other` | Other agents | plugin | global | Manual: install the plugin dir per your agent's docs |

Installer rules: files are changed only when they carry remme's marker or key; existing files are backed up to `.bak`; unparseable JSON (including JSONC comments) is reported as manual and left untouched; a failing target never blocks the others.

```bash
node dist/cli.js install --target all --dry-run          # preview every target
node dist/cli.js install --target codex --scope global   # user-level instead of project
node dist/cli.js uninstall --target claude --dir <project>
```

## Memory rules

These rules tell an agent when to recall and when to write. The installer copies them into `AGENTS.md` (Codex) and into the remme skill (all other skill-aware targets). The source is [`src/assets/agents-fragment.md`](src/assets/agents-fragment.md).

**Recall (`memory_search`)**

- Before a non-trivial task, search the project name and key technology terms for past decisions and pitfalls.
- On an error or bug, search the error keywords for an existing solution.
- Before a technology choice or architecture decision, search the technology name.
- When the user refers to the past ("last time", "I remember"), search the user's own wording.
- Before a new project or module, search the domain terms.
- Do not recall for simple questions, small talk, or work already done in the current session.
- If nothing comes back, say so. Do not guess.

**Write (`memory_write`)**

- After solving a non-trivial bug: the root cause and the fix (`knowledgeType: solution`).
- After an architecture or technology decision: the decision and its reason (`decision`).
- After finding a pitfall: the pitfall and how to avoid it (`pitfall`).
- After confirming a reusable pattern: the pattern (`pattern`).
- For pitfalls and reusable fixes, set `triggerPaths` / `triggerCommands` / `triggerKeywords` so hook warnings can fire before the mistake repeats.
- When the user asks you to remember something: write it as asked.
- Do not write temporary debugging steps, routine operations, or unverified guesses.
- Use `memory_update` to correct an existing memory instead of writing a duplicate.

**Promote and link**

- Confirmed knowledge: `memory_promote` (status `confirmed` or `verified`).
- Related memories: `memory_link` with `derived_from`, `supports`, `corrects`, `supersedes`, `verifies` or `related_to`.
- Inside a multi-agent run or task: include optional `runId`, `taskId`, `outcome` (`succeeded` | `failed`), `filesModified` and `evidenceRef` on durable memories so decisions and verification evidence stay linked.

**Cross-agent short-term mailbox (`agent_send` / `agent_check` / `agent_reply`)**

- Short-term collaboration (handoff, question, status, worker_done) across concurrent agents, addressed to an agent name, `project:<name>`, `run:<id>` or `@all`.
- Mailbox messages expire by TTL in SQLite + `inbox-index.json` and are never written to `memory/*.md`; call `memory_write` only when an outcome or decision deserves durable retention.
- `agent_check` peeks without consuming (`peek=true`), delivers per recipient by default, or acknowledges (`ack=true` / `ackIds`).

Search results enter the agent's context but are never saved automatically: writing is always an explicit tool call.

### Pitfall warnings (opt-in)

`install --hooks` adds pitfall-warning hooks for **Claude Code, Devin, Cursor, Codex, OpenCode, and Antigravity**. Prompt hooks also surface a one-line notice per unread cross-agent mailbox message (once per session). When a tool call or tool failure matches a `confirmed`/`verified` memory's trigger fields, the agent gets a short warning with a `memory_read` pointer. `PreToolUse` blocks the call once per session per memory and shows the reason — the retry is allowed. Prompt and failure hooks inject a context note instead (Cursor cannot inject prompt context, and OpenCode warns on tool calls only). Codex hooks stay inactive until trusted via `/hooks`. Hooks fail open, never touch the database, and cost ~50 ms per call. Every other target stays explicit-`memory_search` only.

```bash
node dist/cli.js install --target claude,devin,cursor,codex,opencode,antigravity --hooks
node dist/cli.js uninstall --target claude               # removes our hooks too
```

## MCP tools

| Tool | What it does |
|------|--------------|
| `memory_search` | Keyword + vector search with tag, project, status, knowledge type, entity and date filters |
| `memory_write` | Create a Markdown memory (status `candidate` by default) |
| `memory_update` | Update an existing memory |
| `memory_promote` | Promote a candidate to knowledge, with provenance |
| `memory_link` | Connect two memories into a decision chain |
| `memory_read` | Full text, relations and provenance |
| `memory_list` | List memory files |
| `memory_restore` | Validate a SQLite snapshot with `confirm=true`; online replacement is refused, restore offline instead |
| `memory_import` | Import OpenClaw or Markdown directories, with dry-run |
| `memory_import_status` | Inspect past import batches |
| `memory_import_rollback` | Remove an import batch (`confirm=true`) |
| `agent_send` | Send a short-term mailbox message (handoff, question, status, worker_done) to an agent, `project:<name>`, `run:<id>` or `@all` — TTL-expiring, never written to `memory/*.md` |
| `agent_check` | Read or consume mailbox messages: `peek` to inspect, default per-recipient delivery, `ack`/`ackIds` to acknowledge |
| `agent_reply` | Reply to a message — auto-addresses the sender, inherits project/runId/taskId, acks the original |

## CLI

| Command | Purpose |
|---------|---------|
| `node dist/cli.js mcp` | run the MCP stdio server |
| `node dist/cli.js targets` | list install targets |
| `node dist/cli.js install --target <id,...\|all> [--scope project\|global] [--dir <path>] [--dry-run]` | install into agents |
| `node dist/cli.js uninstall --target <id,...\|all> [...]` | remove what remme wrote |
| `node dist/cli.js init` | show the effective config and the memory rules |
| `node dist/cli.js status` / `reindex` | index status / rebuild the index |
| `node dist/cli.js import <markdown\|openclaw> --source <dir>` | import memories |
| `node dist/cli.js embed` | backfill missing embeddings |

## Data location

```text
~/.remme/
├── memory.db            # SQLite index (rebuildable) + agent_messages mailbox
├── memory.db.bak        # single backup point
├── memory/              # Markdown source of truth
├── plugin/              # Agent Plugins package written by the installer
├── warnings-index.json  # pitfall-warning cache the hook reads (rebuilt on change)
├── inbox-index.json     # unread-mail mirror the hook reads (rebuilt on change)
├── hook-state.json      # per-session hook dedup
└── config.json          # optional overrides
```

Set `REMME_CONFIG` to use a different config file. `dbPath` and `memoryDir` can point elsewhere. Tests use temporary directories and never touch your data.

## Development

```bash
npm run build      # bundle dist/cli.js + dist/hook.js and generate plugin.json, mcp.json, .mcp.json, skills/
npm run typecheck
npm test           # unit + component tests (MCP stdio and installer run against dist/cli.js)
npm run verify     # all of the above
```

## Design boundaries

- Vector search is an exact local scan; no HNSW/ANN index yet.
- Recall is explicit `memory_search` by default; opt-in `--hooks` installs bounded pitfall warnings for Claude Code, Devin, Cursor, Codex, OpenCode and Antigravity (confirmed/verified memories with explicit triggers only, once per session, fail-open).
- The hook binary never opens SQLite or loads the embedding model — it reads only the JSON mirrors, so a cold hook call costs ~50 ms.
- Cross-agent chat lives in the TTL mailbox, never in `memory/*.md`; hook injection is capped at 3 warnings + 3 mail notices per prompt (~1 KB worst case).
- No unattended LLM memory consolidation, no full conversation indexing.
- Only local embeddings; no remote embedding provider or HTTP/SSE transport yet.
- Plugin packages are built locally (`dist/` is not committed), so install from a clone.

Design notes: [`docs/SPEC.md`](docs/SPEC.md), [`docs/MULTI-AGENT-PROTOCOL-SPEC.md`](docs/MULTI-AGENT-PROTOCOL-SPEC.md), [`docs/PLATFORM-ADAPTATION.md`](docs/PLATFORM-ADAPTATION.md), [`docs/OPENCLAW-IMPORT-DESIGN.md`](docs/OPENCLAW-IMPORT-DESIGN.md).

## License

MIT. See [`LICENSE`](LICENSE).
