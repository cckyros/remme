---
name: remme
description: "Recall and save cross-agent memories with remme: search past decisions and pitfalls before non-trivial work, and record verified solutions afterwards. Local-first shared memory for AI agents: Markdown you can read, SQLite search, one MCP endpoint for 23 agent clients."
---
<!-- remme:skill -->
# remme memory skill

Use the `remme` MCP tools (memory_search, memory_write, memory_update, memory_promote, memory_link, memory_read, memory_list) for durable, reusable knowledge, and (agent_send, agent_check, agent_reply) for short-term cross-agent handoffs and coordination.

## remme memory rules

remme is a local memory shared by all your agents. Markdown files are the source of truth and SQLite is a rebuildable index. Search results enter the current context but are never saved automatically: write what is worth keeping.

### When to recall (memory_search)

- Before starting a non-trivial task: search the project name plus key technology terms for past decisions and pitfalls.
- When you hit an error or bug: search the error keywords for an existing solution.
- Before a technology choice or architecture decision: search the technology name and reuse earlier decisions.
- When the user refers to the past ("last time", "I remember", "before"): search the user's own wording.
- Before starting a new project or module: search the project or domain terms for related context.
- When unsure how to implement something: search the feature keywords for an existing pattern or solution.
- Do not recall for simple questions, small talk, or work already done in the current session.
- If a search returns nothing, say so. Do not guess. Widen the query only when the user asks.

### When to write (memory_write)

- After solving a non-trivial bug: record the root cause and the fix (knowledgeType: solution).
- After an architecture or technology decision: record the decision and its reason (knowledgeType: decision).
- After finding a pitfall: record the pitfall and how to avoid it (knowledgeType: pitfall).
- After confirming a reusable pattern: record the pattern (knowledgeType: pattern).
- When the user explicitly asks you to remember something: write it as requested.
- Do not write: temporary exploration or debugging steps, routine operations, or unverified guesses.
- Use memory_update to correct an existing memory instead of writing a duplicate.
- New writes start as status "candidate". Set importance (1-10) and tags so they can be recalled later.
- For pitfalls and reusable fixes, also set triggerPaths / triggerCommands / triggerKeywords (file globs, command regexes, keywords) so lifecycle hooks can warn agents before they repeat the mistake. In commands, keywords only match as detached tokens — use triggerCommands regexes for path/identifier-level matching. Only confirmed/verified memories with triggers participate in warnings.

### Promote and link

- When a candidate is confirmed, call memory_promote (status "confirmed" or "verified").
- Connect related memories with memory_link using derived_from, supports, corrects, supersedes, verifies, or related_to.
- When working inside a multi-agent run or task, include optional runId, taskId, outcome ("succeeded" | "failed"), filesModified, and evidenceRef on durable memories so decisions and verification evidence stay linked.

### Cross-agent short-term mailbox (agent_send / agent_check / agent_reply)

- Use agent_send / agent_check / agent_reply for short-term collaboration (handoff, question, status, worker_done) across concurrent agents.
- When starting a collaborative multi-agent session or picking up a handoff (especially in clients without prompt hooks such as Cursor or OpenCode), call agent_check to inspect pending messages.
- Mailbox messages are short-term (TTL-expiring in SQLite + inbox-index.json) and never written to memory/*.md; only call memory_write when an outcome or decision deserves durable retention.
- Use peek=true on agent_check to inspect without consuming; ack=true or ackIds to mark messages handled.

### Safety

- Never store secrets, tokens, passwords, cookies, or private configuration values in a memory.
- memory_restore is offline-only: stop every remme client before restoring the SQLite snapshot.
