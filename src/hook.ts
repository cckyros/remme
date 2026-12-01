// remme-hook: lifecycle-hook entry point (dist/hook.js). Reads one hook payload
// on stdin, matches it against the warnings index and prints the platform's
// JSON response on stdout. Always exits 0 and stays silent on any problem —
// a hook must never block the agent.
//
// Usage: node dist/hook.js remme-hook <prompt|pretool|posttool> [claude|devin|cursor|codex|opencode|antigravity]
// The "remme-hook" literal is the installer's ownership marker.
import { loadConfig } from "./config.ts";
import {
  formatBlockReason, formatWarnings, loadHookState, matchWarnings, saveHookState,
  sessionOf, warningsForHook, type WarningEntry,
} from "./triggers.ts";
import { formatInboxNotice, matchInboxEntries, readInboxIndex } from "./mailbox.ts";

const MAX_INPUT = 64_000;
const SELF_TIMEOUT_MS = 8_000;

type Platform = "claude" | "devin" | "cursor" | "codex" | "opencode" | "antigravity";
type Event = "prompt" | "pretool" | "posttool";
const PLATFORMS: readonly string[] = ["claude", "devin", "cursor", "codex", "opencode", "antigravity"];

function detectPlatform(arg: string | undefined): Platform {
  // Antigravity uses its own hooks.json schema and may run as an extension
  // inside Devin/VS Code, so an explicit "antigravity" arg wins over host env.
  if (arg === "antigravity") return "antigravity";
  // The host environment wins over the installed arg: Devin also executes
  // .claude/settings.json hooks, and DEVIN_PROJECT_DIR is set for hook commands.
  if (process.env.DEVIN_PROJECT_DIR) return "devin";
  if (process.env.CLAUDE_PROJECT_DIR) return "claude";
  return PLATFORMS.includes(arg ?? "") ? (arg as Platform) : "claude";
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      if (data.length > MAX_INPUT) { process.stdin.destroy(); resolve(data.slice(0, MAX_INPUT)); }
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

/** Collect candidate file paths and command strings from a tool_input or Antigravity toolCall.args object. */
function toolIO(input: Record<string, unknown>): { paths: string[]; commands: string[] } {
  const toolCall = isObj(input.toolCall) ? input.toolCall : undefined;
  const toolInput = isObj(input.tool_input)
    ? input.tool_input
    : (toolCall && isObj(toolCall.args) ? toolCall.args : {});
  const paths: string[] = [];
  const commands: string[] = [];
  const PATH_KEYS = [
    "file_path", "filePath", "notebook_path", "path", "Path", "filename",
    "target_file", "TargetFile", "file", "AbsolutePath", "DirectoryPath",
  ];
  const CMD_KEYS = ["command", "cmd", "shell_command", "script", "CommandLine"];
  for (const [key, value] of Object.entries(toolInput)) {
    if (typeof value === "string") {
      if (PATH_KEYS.includes(key)) paths.push(value);
      if (CMD_KEYS.includes(key)) commands.push(value);
    } else if ((key === "files" || key === "file_paths" || key === "paths") && Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") paths.push(item);
    }
  }
  return { paths, commands };
}

function eventName(platform: Platform, event: Event): string {
  if (event === "prompt") return platform === "antigravity" ? "PreInvocation" : "UserPromptSubmit";
  if (event === "posttool") return platform === "claude" ? "PostToolUseFailure" : "PostToolUse";
  return "PreToolUse";
}

function noop(platform: Platform, event: Event): void {
  if (platform !== "antigravity") return;
  process.stdout.write(event === "pretool" ? '{"decision":"allow"}\n' : "{}\n");
}

function additionalContext(platform: Platform, name: string, context: string): void {
  if (platform === "antigravity") {
    process.stdout.write(JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: context } }],
    }) + "\n");
    return;
  }
  // Cursor output fields are snake_case and top-level; there is no event name.
  if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ additional_context: context }) + "\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: name, additionalContext: context },
  }) + "\n");
}

function preToolDecision(platform: Platform, reason: string): void {
  if (platform === "antigravity") {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
  } else if (platform === "cursor") {
    process.stdout.write(JSON.stringify({ permission: "deny", user_message: reason, agent_message: reason }) + "\n");
  } else if (platform === "devin" || platform === "opencode") {
    process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }) + "\n");
  }
}

/** Partition fresh matches from ones already surfaced to this session. */
function fresh(entries: WarningEntry[], seen: Set<string>): WarningEntry[] {
  return entries.filter((e) => !seen.has(e.path));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "remme-hook") argv.shift();
  const event = argv[0] as Event | undefined;
  if (event !== "prompt" && event !== "pretool" && event !== "posttool") return;
  const platform = detectPlatform(argv[1]);

  const raw = await readStdin();
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObj(parsed)) { noop(platform, event); return; }
    input = parsed;
  } catch { noop(platform, event); return; }

  // Antigravity PostToolUse only accepts `{}` and cannot inject model context.
  if (platform === "antigravity" && event === "posttool") { noop(platform, event); return; }

  const config = loadConfig();
  // Cursor sends conversation_id; Antigravity sends conversationId; the rest send session_id.
  const sessionId = str(input.session_id) ?? str(input.conversation_id) ?? str(input.conversationId) ?? "unknown";
  const roots = Array.isArray(input.workspace_roots)
    ? input.workspace_roots
    : (Array.isArray(input.workspacePaths) ? input.workspacePaths : []);
  const fallbackCwd = process.env.DEVIN_PROJECT_DIR ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  // Antigravity plugin hooks execute with <plugin-root> as process.cwd(); if
  // the payload omitted both cwd and workspacePaths, do not misidentify the
  // plugin folder (.../plugins/remme) as the user's active project.
  const pluginCwd = platform === "antigravity" && /[\\/]plugins[\\/]remme[\\/]?$/i.test(fallbackCwd);
  const cwd = str(input.cwd) ?? str(roots[0]) ?? (pluginCwd ? "" : fallbackCwd);
  const entries = warningsForHook(config);
  const inbox = event === "prompt" && platform !== "cursor" ? readInboxIndex(config) : [];
  if (!entries.length && !inbox.length) { noop(platform, event); return; }

  const state = loadHookState(config);
  const session = sessionOf(state, sessionId);
  const ctxSeen = new Set(session.ctx);
  const blkSeen = new Set(session.blk);
  const mailSeen = new Set(session.mail ?? []);
  let dirty = false;

  const { paths, commands } = toolIO(input);

  if (event === "prompt") {
    // Cursor's beforeSubmitPrompt can only continue/block — it cannot inject
    // context, so prompt warnings are not wired for it.
    if (platform === "cursor") return;
    const text = str(input.prompt) ?? str(input.lastUserInput) ?? "";
    const hits = entries.length ? fresh(matchWarnings(entries, { text, cwd }), ctxSeen) : [];
    const runId = str(process.env.REMME_RUN_ID) ?? str(process.env.ORCA_RUN_ID);
    const taskId = str(process.env.REMME_TASK_ID) ?? str(process.env.ORCA_TASK_ID);
    const mailHits = inbox.length
      ? matchInboxEntries(inbox, { platform, agent: config.agent, cwd, runId, taskId }).filter((m) => !mailSeen.has(m.id))
      : [];
    if (!hits.length && !mailHits.length) { noop(platform, event); return; }
    const parts: string[] = [];
    if (hits.length) {
      for (const h of hits) { session.ctx.push(h.path); dirty = true; }
      parts.push(formatWarnings(hits));
    }
    if (mailHits.length) {
      session.mail ??= [];
      for (const m of mailHits) { session.mail.push(m.id); dirty = true; }
      parts.push(formatInboxNotice(mailHits));
    }
    session.updatedAt = new Date().toISOString();
    additionalContext(platform, eventName(platform, event), parts.join("\n\n"));
  } else if (event === "pretool") {
    // Commands match triggerCommands and detached keywords only — loose
    // keyword substring flooded warnings with path-embedded false hits.
    const hits = fresh(matchWarnings(entries, { paths, commands, cwd }), blkSeen);
    if (!hits.length) { noop(platform, event); return; }
    for (const h of hits) { session.blk.push(h.path); dirty = true; }
    session.updatedAt = new Date().toISOString();
    preToolDecision(platform, formatBlockReason(hits));
  } else {
    // posttool: Devin and Codex fire PostToolUse for every tool — only failures
    // matter. Claude Code and Cursor have dedicated failure-only events.
    if (!toolFailed(platform, input)) return;
    const response = isObj(input.tool_response) ? input.tool_response : {};
    const respText = typeof input.tool_response === "string" ? input.tool_response.slice(0, 2000) : "";
    // Codex's tool_response shape varies by tool — a truncated JSON dump keeps
    // error keywords (stderr/message/...) matchable regardless of field names.
    const respJson = isObj(input.tool_response) ? JSON.stringify(input.tool_response).slice(0, 1500) : "";
    const errorText = [str(input.error), str(input.error_message), str(response.error), str(response.output), respText, respJson]
      .filter(Boolean).join("\n").slice(0, 4000);
    // Loose keywords apply to the failure prose only; the command itself is
    // already matched (strictly) via paths/commands.
    const text = [str(input.tool_name), errorText].filter(Boolean).join("\n");
    const hits = fresh(matchWarnings(entries, { paths, commands, text, cwd }), ctxSeen);
    if (!hits.length) return;
    for (const h of hits) { session.ctx.push(h.path); dirty = true; }
    session.updatedAt = new Date().toISOString();
    additionalContext(platform, eventName(platform, event), formatWarnings(hits));
  }

  if (dirty) saveHookState(config, state);
}

/** Whether a posttool payload represents a failed tool call. Codex's
 *  tool_response shape is tool-specific, so only explicit failure markers
 *  count; anything ambiguous stays silent (fail-open). */
function toolFailed(platform: Platform, input: Record<string, unknown>): boolean {
  const response = input.tool_response;
  if (platform === "devin") return isObj(response) && response.success === false;
  if (platform !== "codex") return true; // claude PostToolUseFailure / cursor postToolUseFailure
  if (isObj(response)) {
    if (response.success === false || response.isError === true || response.is_error === true) return true;
    const code = response.exitCode ?? response.exit_code ?? response.exitStatus ?? response.statusCode;
    if (typeof code === "number" && code !== 0) return true;
    return typeof response.error === "string" && response.error.trim().length > 0;
  }
  if (typeof response === "string") {
    return /\b(exit(ed)? (with )?(code|status)\s*[1-9]\d*|command failed|failed with exit|error:|exception|traceback)\b/i.test(response);
  }
  return false;
}

// Fail-open: any unexpected error exits silently with status 0.
const guard = setTimeout(() => process.exit(0), SELF_TIMEOUT_MS);
guard.unref();
main().catch(() => {}).finally(() => process.exit(0));
