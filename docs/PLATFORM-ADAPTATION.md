# remme — 全平台插件适配文档

## 概述

remme 需要作为一个 MCP 插件适配到所有主流 AI agent 平台。本文档定义了适配架构、目标平台清单、每个平台的适配策略，以及实现路径。

> **范围说明**：23 个目标均已在 `src/install/targets.ts` 实现（native 9、skill 4、plugin 10）。自动写入的目标由组件测试覆盖配置格式；需要外部 CLI 或手动操作的目标返回具体步骤。各目标的自动化程度见 README 平台表。

参考实现：`goal-acceptance`，其框架层（`src/framework/`）提供了完整的插件适配基础设施，业务层（`src/plugin/`）提供身份声明和工具定义。

## 核心架构

### 分层设计

```
┌─────────────────────────────────────────┐
│  业务层 (src/plugin/)                    │
│  manifest.ts  — 身份声明（唯一来源）       │
│  tools.ts     — MCP 工具定义              │
│  targets/     — 各平台适配器              │
├─────────────────────────────────────────┤
│  安装层 (src/install/)                   │
│  manifest.ts  — PluginManifest 类型定义   │
│  registry.ts  — TargetAdapter 契约 + 调度 │
│  cli.ts       — CLI 骨架（install/uninstall/config/mcp） │
│  wizard.ts    — 交互式安装向导             │
│  config.ts    — 配置系统（env > project > global > default） │
│  mcp-runtime.ts — stdio MCP server       │
│  paths.ts     — 包路径解析                │
│  safe-fs.ts   — 安全文件操作（marker/backup） │
│  hooksettings.ts — Claude Code hook 配置  │
└─────────────────────────────────────────┘
```

### 身份声明（Single Source of Truth）

`manifest.ts` 是 remme 身份的唯一来源。所有其他身份文件（`plugin.json`、`mcp.json`、`.mcp.json`、`marketplace.json`）由 `build.mjs` 从 manifest 生成，提交到 git，使 repo 本身就是有效的插件安装源。

remme 的 manifest：

```typescript
export const manifest: PluginManifest = {
  name: "remme",
  version: "0.1.0",
  brand: "remme",
  description: "Lightweight local MCP memory server with SQLite vector search.",
  githubSlug: "user/remme",

  markers: {
    hook: "remme-hook",
    hookCommand: "remme-hook",
    skill: "remme:skill",
    command: "remme:command",
    commandFile: "remme.md",
    skillDir: "remme",
    configDir: ".remme",
    cursorDir: "remme",
    cursorMarkerFile: ".remme-managed",
    cursorMarker: "remme:managed",
    agentsStart: "<!-- remme:start -->",
    agentsEnd: "<!-- remme:end -->",
  },

  config: [
    { key: "dbPath", label: "SQLite database path", type: "string", env: "REMME_DB_PATH", default: "", placeholder: "~/.remme/memory.db" },
    { key: "memoryDir", label: "Memory markdown directory", type: "string", env: "REMME_MEMORY_DIR", default: "", placeholder: "~/.remme/memory/" },
    { key: "embeddingModel", label: "Embedding model", type: "string", env: "REMME_EMBEDDING_MODEL", default: "Xenova/all-MiniLM-L6-v2" },
    { key: "vectorWeight", label: "Vector search weight", type: "number", env: "REMME_VECTOR_WEIGHT", default: 0.7 },
    { key: "textWeight", label: "Keyword search weight", type: "number", env: "REMME_TEXT_WEIGHT", default: 0.3 },
    { key: "maxResults", label: "Max search results", type: "number", env: "REMME_MAX_RESULTS", default: 6 },
    { key: "minScore", label: "Min similarity threshold", type: "number", env: "REMME_MIN_SCORE", default: 0.25 },
    { key: "ftsTokenizer", label: "FTS5 tokenizer", type: "string", env: "REMME_FTS_TOKENIZER", default: "trigram" },
    { key: "mmrLambda", label: "MMR lambda", type: "number", env: "REMME_MMR_LAMBDA", default: 0.7 },
    { key: "mmrEnabled", label: "Enable MMR diversity", type: "boolean", env: "REMME_MMR_ENABLED", default: true },
  ],

  tools, // 从 tools.ts 导入

  skill: { filename: "SKILL.md" },
  // hook 是可选能力：install --hooks 时为支持的平台写生命周期 hook（claude/devin/cursor/codex 写 JSON 配置，opencode 写插件文件）
};
```

### TargetAdapter 契约

每个平台对应一个 `TargetAdapter`，实现统一接口：

```typescript
export interface TargetAdapter {
  id: string;                    // 唯一标识，如 "claude"、"codex"
  kind: TargetKind;              // "native" | "skill" | "plugin"
  label: string;                 // 向导菜单显示名
  scope: Scope;                  // "project" | "global" | "both"
  detect: (ctx: InstallContext) => DetectStatus | Promise<DetectStatus>;
  install: (ctx: InstallContext) => TargetResult | Promise<TargetResult>;
  uninstall: (ctx: InstallContext) => TargetResult | Promise<TargetResult>;
  manualHint?: string;           // 未检测到时显示的安装提示
}
```

三种 kind 的含义：
- **native**：agent 有自己的 MCP 配置格式，适配器直接写配置文件（Claude Code 的 settings.json、Codex 的 config.toml）
- **skill**：agent 读 Agent Skills 但不实现 Agent Plugins 标准，适配器复制 skill 到 `.agents/skills/`
- **plugin**：agent 实现 Agent Plugins 开放标准（agent-plugins.org），适配器物化共享插件目录

### 安全规则（所有适配器必须遵守）

1. **marker 检查**：写文件前检查是否包含 remme 的 marker，有才覆盖，没有则不碰用户文件
2. **备份**：覆盖前 `backupFile()`，保留原始文件
3. **幂等**：重复安装不产生副作用，检测到已有配置则报告 "idempotent, no change"
4. **隔离失败**：一个平台安装失败不阻塞其他平台
5. **dry-run**：支持 `--dry-run`，只报告不写入
6. **卸载安全**：只移除带 marker 的内容，不碰用户其他配置

## 目标平台清单

### Native 适配器（9 个，已实现）

这些 agent 有自己的 MCP 配置格式，适配器直接写入文档化的配置文件，并自动注入 `REMME_AGENT=<targetId>` 环境变量（MCP `initialize` 也会用 `clientInfo.name` 兜底）。

| ID | Label | 配置位置 | 配置格式 | scope |
|----|-------|---------|---------|-------|
| `claude` | Claude Code | `.claude/settings.json` / `~/.claude/settings.json` | JSON, mcpServers | both |
| `codex` | Codex | `.codex/config.toml` / `~/.codex/config.toml` | TOML, [mcp_servers] | both |
| `opencode` | OpenCode | `opencode.json` / `<appDir>/opencode/opencode.json` | JSON, mcp.local | both |
| `qwen` | Qwen Code | `.qwen/settings.json` / `~/.qwen/settings.json` | JSON, mcpServers | both |
| `reasonix` | Reasonix | `.mcp.json` / `<reasonixHome>/config.toml` | JSON / TOML | both |
| `kilo` | Kilo Code | `.kilo/kilo.json` / `~/.config/kilo/kilo.json` | JSON, mcp.local | both |
| `workbuddy` | WorkBuddy | `.mcp.json` / `~/.codebuddy/.mcp.json` | JSON, mcpServers (stdio) | both |
| `devin` | Devin | `.devin/mcp_config.json` / `<appDir>/devin/mcp_config.json` | JSON, mcpServers | both |
| `antigravity` | Antigravity | `.agents/mcp_config.json` / `~/.gemini/config/plugins/remme`（旧版 `~/.gemini/config/mcp_config.json`） | JSON, mcpServers / 原生插件 | both |

### Skill 适配器（4 个，已实现）

这些 agent 读 Agent Skills 但不实现 Agent Plugins 标准。适配器复制 SKILL.md 到共享 `.agents/skills/remme/`，并打印手动安装命令。skill 复制由共享安装逻辑完成；客户端无法自动配置 MCP 时返回手动步骤。

| ID | Label | skill 位置 | MCP 配置 | scope |
|----|-------|-----------|---------|-------|
| `trae` | Trae | `.trae/skills/remme/` | 手动（IDE GUI） | project |
| `pi` | pi | `.agents/skills/remme/` | `~/.pi/agent/mcp.json`（可选） | project |
| `omp` | OMP | `.agents/skills/remme/` | 自动注册 `.mcp.json` | project |
| `dsh` | DSH | `.agents/skills/remme/` | `dsh plugin add` 命令 | project |

### Plugin 适配器（10 个，已实现）

这些 agent 实现 Agent Plugins 开放标准（agent-plugins.org）。适配器物化一个共享插件目录（`~/.remme/plugin/`），包含 `plugin.json` + `mcp.json` + `.mcp.json` + `skills/`，然后按各平台方式注册。Cursor、VS Code 直接写入配置；Copilot、Hermes、Grok、ChatGPT & Codex、NanoClaw 在对应 CLI 存在时执行其插件命令；Kiro、OpenClaw、other 为手动指引。

| ID | Label | 注册方式 | scope |
|----|-------|---------|-------|
| `copilot` | GitHub Copilot | `copilot plugin install` 或 `enabledPlugins` | global |
| `cursor` | Cursor | 复制到 `~/.cursor/plugins/remme/` | global |
| `kiro` | Kiro | 手动导入 | global |
| `openclaw` | OpenClaw | `openclaw.plugin.json` + `openclaw-dist/` | global |
| `hermes` | Hermes | `hermes plugin install` | global |
| `vscode` | VS Code | settings.json MCP 配置 | global |
| `chatgpt-codex` | ChatGPT Codex | codex marketplace shim | global |
| `grok` | Grok | `grok plugin install` | global |
| `nanoclaw` | NanoClaw | `ncl groups create --template` | global |
| `other` | Other | 手动指导 | global |

**合计 23 个目标平台，全部已实现于 `src/install/targets.ts`。** 本文档中的 `native-*.ts`、`plugin-agents.ts` 等文件名沿用参考实现 goal-acceptance 的命名；remme 将它们合并在 `src/install/` 下。

## 适配器实现细节

### 1. Claude Code（`native-claude.ts`）

**安装内容**：
- `.claude/settings.json`：`mcpServers.remme` 条目（`node <dist/cli.js> mcp`，绝对路径）
- `.claude/skills/remme/SKILL.md`：skill 文件

**MCP 配置格式**：
```json
{
  "mcpServers": {
    "remme": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/remme/dist/cli.js", "mcp"]
    }
  }
}
```

**remme 特殊处理**：hook 是可选能力——`install --hooks` 时为 Claude Code 在 `.claude/settings.json` 写 hooks，为 Devin 写 `.devin/hooks.v1.json`（项目级）或 `config.json` 的 hooks 键（全局）；Cursor 写 `~/.cursor/hooks.json`（`version: 1` + 扁平条目）；Codex 写 `.codex/hooks.json` 或 `~/.codex/hooks.json`（Claude 式嵌套条目，需 `/hooks` 信任后生效）；OpenCode 在 `.opencode/plugins/`（项目）或 `~/.config/opencode/plugins/`（全局）生成 `remme.js` V2 插件；Antigravity 写命名 hook 块（项目级 `.agents/hooks.json`，全局级随原生插件落入 `~/.gemini/config/plugins/remme/hooks.json` 或旧版 `~/.gemini/config/hooks.json`）。其余目标不写 hook。默认只写 MCP 配置 + skill。

### 2. Codex（`native-codex.ts`）

**安装内容**：
- `config.toml`（项目：`.codex/config.toml`，全局：`~/.codex/config.toml`）：`[mcp_servers."remme"]` 受管块（`# remme:start` ... `# remme:end`）
- `AGENTS.md`（项目：仓库根目录，全局：`~/.codex/AGENTS.md`）：记忆规则受管块（`<!-- remme:start -->` ... `<!-- remme:end -->`）
- `.agents/skills/remme/SKILL.md`：共享 skill（project scope only）

**TOML 配置格式**：
```toml
[mcp_servers."remme"]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/remme/dist/cli.js", "mcp"]
tool_timeout_sec = 180
```

**特殊处理**：Codex 的 `models.json` 有一个 bug（openai/codex#36382），`supports_search_tool: true` 会隐藏所有 `mcp__*` 工具。适配器自动将其翻转为 `false`。

**坑警示 hook**（`--hooks`）：写 `<scope>/.codex/hooks.json`（项目）或 `~/.codex/hooks.json`（全局），结构与 Claude Code 相同（事件 → matcher 组 → `type:"command"` 处理器）。事件为 `PreToolUse`/`UserPromptSubmit`/`PostToolUse`，matcher 覆盖 `Bash|apply_patch|Edit|Write|mcp__`。**注意**：非托管 hook 需用户在 Codex 内用 `/hooks` 审查信任后才生效（`codex exec` 可用 `--dangerously-bypass-hook-trust` 跳过）；`PostToolUse` 对成功调用也触发，hook 内部按 `tool_response` 的失败标记过滤（exit_code≠0、success=false、error 字段等）。**Windows**：Codex 经 PowerShell 解析 hook 命令，开头带引号的路径会被当作字符串字面量导致 spawn 失败——安装器在 Windows 下把命令包装为 `cmd /c ""<node>" "<hook.js>" remme-hook …"`（已在 codex-cli 0.169.0 实测拦截生效）。

### 3. OpenCode（`native-opencode.ts`）

**配置格式**（command 是数组）：
```json
{
  "mcp": {
    "local": {
      "remme": {
        "type": "local",
        "command": ["/absolute/path/to/node", "/absolute/path/to/remme/dist/cli.js", "mcp"],
        "enabled": true
      }
    }
  }
}
```

**坑警示 hook**（`--hooks`）：OpenCode 没有 JSON hook 配置，适配器在 `.opencode/plugins/remme.js`（项目）或 `~/.config/opencode/plugins/remme.js`（全局）生成一个 V2 插件：`ctx.tool.hook("execute.before")` 把工具名和参数转发给 `dist/hook.js`（platform=`opencode`），命中时 `throw` 阻止执行（每会话每记忆一次，重试放行）。插件是纯 `node:` 内置模块的默认导出对象，不依赖 `@opencode/plugin`（本地插件无法解析该包，opencode#50434）。仅覆盖工具执行前警示；OpenCode 插件 API 没有对应的提示词注入/失败后上下文通道。

### 4. GitHub Copilot（`plugin-agents.ts`）

**安装方式**：
- 首选：`copilot plugin install <物化插件目录>`（`~/.remme/plugin/`，CLI 不存在时打印步骤）
- Fallback：写入 `~/.copilot/settings.json` 的 `enabledPlugins` 数组

**物化目录**：`~/.remme/plugin/`，包含 6 个文件：
```
plugin.json    — Agent Plugins 标准身份
mcp.json       — MCP 配置（Claude 格式）
.mcp.json      — Copilot 原生 MCP 约定（与 mcp.json 字节一致）
skills/        — SKILL.md + references/
openclaw.plugin.json — OpenClaw 原生插件身份
openclaw-dist/ — OpenClaw 编译产物
```

### 5. Cursor（`plugin-agents.ts`）

**安装方式**：复制物化目录到 `~/.cursor/plugins/remme/`（实际为 `plugins/local/remme`），写入 marker 文件 `.remme-managed`。

**坑警示 hook**（`--hooks`，仅全局 scope）：写 `~/.cursor/hooks.json`，结构为 `{"version": 1, "hooks": {"preToolUse": [...], "postToolUseFailure": [...]}}`——事件名 camelCase、条目扁平（`{command, matcher, timeout}`，无嵌套 `hooks` 数组）。stdin 用 `conversation_id`/`tool_name`/`tool_input`/`workspace_roots`；拦截输出为 `{permission:"deny", user_message, agent_message}`，失败后注入为顶层 `additional_context`（snake_case）。Cursor 的 `beforeSubmitPrompt` 不能注入上下文，因此不接提示词警示；`preToolUse`/`postToolUseFailure` 的 matcher 覆盖 `Shell|Read|Write|Delete|Task|MCP:*`。项目级 `.cursor/hooks.json` 目前未安装（cursor target 仅全局）。

### 6. Trae（`skill-agents.ts`）

**安装方式**：复制 skill 到 `.trae/skills/remme/`，返回 `manual` 状态 + GUI 导入指导（Trae 是 IDE，无 CLI）。

### 7. Devin（`src/install/targets.ts`）

**配置位置**：项目级 `.devin/mcp_config.json` + `.devin/hooks.v1.json`；全局级 `<appDir>/devin/mcp_config.json` + `<appDir>/devin/config.json`（Windows 为 `%APPDATA%\devin\`，Unix 为 `~/.config/devin/`）
**配置格式**：JSON, `mcpServers.remme`（带 `env.REMME_AGENT = "devin"`）

### 8. Antigravity（`src/install/targets.ts` + `src/install/hooks.ts`）

**项目级**（`--scope project`）：写 `.agents/mcp_config.json`（`mcpServers.remme`，带 `env.REMME_AGENT = "antigravity"`）、`.agents/skills/remme/SKILL.md` 及可选 `.agents/hooks.json`。

**全局级**（`--scope global`，按版本双形态）：
- **新版（原生插件，检测到 `agy` CLI 或 `~/.gemini/config/plugins`）**：物化 `~/.remme/plugin-antigravity` 并复制到 `~/.gemini/config/plugins/remme`（检查 `.remme-managed` 避免覆盖用户自建插件），包含 `plugin.json`、`skills/remme/SKILL.md`、`rules/AGENTS.md`（always-on 规则）、`mcp_config.json`（原生加载器，绝对路径 `node`）、`mcp.json`（Agent Plugins spec 模式，裸 `node` + `type: "stdio"`）及可选 `hooks.json`（不传 `--hooks` 时清理目标中残留的 `hooks.json`）；同时迁移清除 `~/.gemini/config/` 下 remme 自有的旧 `mcp_config.json`/`hooks.json`/全局 skill 条目。
- **旧版（无插件加载器）**：直接写 `~/.gemini/config/mcp_config.json`、`~/.gemini/config/skills/remme/SKILL.md` 及可选 `~/.gemini/config/hooks.json`。

**坑警示 + 信箱 hook**（`--hooks`）：顶层命名 hook 键 `"remme"`，`PreToolUse` 为分组结构（`matcher` 覆盖 `edit_file|write_file|run_command|replace_file_content|multi_replace_file_content|write_to_file|mcp_.*`），`PreInvocation` 为扁平处理器数组（`PostToolUse` 在 Antigravity 中无法注入上下文故不挂载）。stdin 为 camelCase（`conversationId`/`workspacePaths`/`lastUserInput`/`toolCall.args`），输出为 `{"decision":"deny"|"allow",...}` 和 `{"injectSteps":[{"systemMessage":{"systemMessage":...}}]}`。**Windows**：Antigravity 通过 `cmd /c` 执行 hook 命令，以 `call "<node>" "<hook.js>" remme-hook …` 避免含空格路径被 `cmd /c` 剥离引号并保持单反斜杠。

## 框架层组件

> 当前实现：`src/install/shared.ts`（安全写入、JSON 路径合并、文本块、skill、plugin 物化、CLI 探测）与 `src/install/targets.ts`（23 个适配器）。旧的 `src/framework/`（5 目标桩实现）已删除，由 `src/install/` 取代。

### CLI 命令（`src/cli.ts` 实际实现）

```
remme mcp                                                               # 启动 stdio MCP server（默认命令）
remme targets                                                           # 列出全部 23 个安装目标
remme install --target <id,...|all> [--scope project|global] [--dir <path>] [--dry-run] [--hooks]
remme uninstall --target <id,...|all> [--scope project|global] [--dir <path>] [--dry-run]
remme init                                                              # 打印生效配置和推荐 AGENTS.md 规则
remme status                                                            # 索引与未读信箱状态（只读，不触发 .bak）
remme reindex                                                           # 重建 SQLite 索引并同步刷新 warnings/inbox JSON 缓存
remme embed                                                             # 补齐缺失的 chunk embeddings
remme import <markdown|openclaw> --source <dir> [--db <path>] [--embedding skip|auto|reuse|rebuild] [--dry-run]
remme import list | status <id> | rollback <id> --confirm | types
```

`install` 无 `--target` 时进入向导模式，自动检测已安装的 agent，让用户多选要适配的平台。

### 安装向导（`wizard.ts`）

零依赖，基于 `node:readline/promises`：
1. 检测所有平台（`detectAll`）
2. 显示多选菜单（检测到的平台默认选中）
3. 询问 scope（project/global/both）
4. 逐个配置项询问（有默认值，Enter 接受）
5. 逐平台安装，汇总结果

### 配置系统（`config.ts`）

优先级：`env > project (.remme/config.json) > global (~/.remme/config.json) > built-in defaults`

与 SPEC.md 的配置设计一致。manifest.config 声明字段，框架自动处理文件布局、env 覆盖、优先级。

### MCP Server（`mcp-runtime.ts`）

手写的 stdio JSON-RPC 2.0 server，零依赖：
- `initialize` → 返回 serverInfo
- `tools/list` → 从 manifest.tools 返回工具清单
- `tools/call` → 调用对应 tool handler
- stdout 只走协议消息，其他走 stderr

### 安全文件操作（`safe-fs.ts`）

- `writeTextFile` / `readTextFile`：基础读写
- `backupFile`：覆盖前备份（`.bak` 后缀）
- `upsertJsonKey`：JSON 文件 key 级 upsert（deep-merge，不碰其他 key）
- `upsertManagedBlock`：marker 包裹的 managed block upsert
- `upsertTomlSection`：TOML section upsert
- `fillTemplate`：`{{placeholder}}` 模板填充

### 路径解析（`paths.ts`）

- `packageRoot()`：从 `import.meta.url` 解析包根目录
- `pluginDir()`：`~/.remme/plugin/`（Agent Plugins 物化目录）
- `packagedSkillPath()`：`skills/remme/SKILL.md`

## Windows 平台特殊处理

### PATH 探测

Windows npm globals 为每个 CLI 创建三个 shim（`.exe`、`.cmd`、`.bat`、`.ps1`）。`which()` 按 PATHEXT 顺序探测：

```typescript
function shimCandidates(name: string): string[] {
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`, `${name}.ps1`, name];
}
```

### .cmd/.bat 执行

Node.js 无法直接 exec `.cmd` 文件（EINVAL）。`runCli()` 通过 `cmd.exe` + `shell:true` 执行，参数用 `winQuote()` 转义：

```typescript
if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
  cmd = `"${bin}"${args.map((a) => ` ${winQuote(a)}`).join("")}`;
  argv = [];
  shell = true;
}
```

### 路径分隔符

所有路径用 `node:path.join()`，自动处理 `\` vs `/`。配置文件中写入的路径用正斜杠（跨平台兼容）。

### VS Code 设置路径

```typescript
function vscodeUserSettingsPath(home: string): string {
  const base = process.platform === "win32"
    ? join(home, "AppData", "Roaming")
    : join(home, ".config");
  return join(base, "Code", "User", "settings.json");
}
```

### Trae 配置目录

```typescript
function traeConfigDir(home: string): string {
  if (process.platform === "win32") return join(home, "AppData", "Roaming", "Trae");
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Trae");
  return join(home, ".config", "Trae");
}
```

## 构建流程（`build.mjs`）

```
src/cli.ts → dist/cli.js                 (ESM, bundled)          [实际]
src/hook.ts → dist/hook.js               (ESM, ~15KB, 无 sqlite/transformers) [remme 的可选坑警示 hook]
src/plugin/dsh-plugin.ts → dist/dsh-plugin.js  [remme 不需要]
src/plugin/openclaw-plugin.ts → openclaw-dist/  [remme 按需]
```

**身份文件生成**（从 manifest）：
- `plugin.json` — Agent Plugins 标准
- `mcp.json` / `.mcp.json` — MCP 配置
- `marketplace.json` — Codex marketplace
- `openclaw.plugin.json` — OpenClaw 插件身份

**skill 同步**：`src/assets/SKILL.md` → `skills/remme/SKILL.md` + `references/`

**remme 简化**：不需要 dsh cordis plugin（remme 不是 dsh 插件）。需要 CLI bundle + hook bundle（`dist/hook.js`，仅 `--hooks` 时被引用）+ identity files + skill sync。

## 实现路径

### 阶段 1：框架层移植

（原计划，已由 `src/install/` 实现取代）从 `goal-acceptance/src/framework/` 移植以下文件；hook 相关文件未移植，remme 用自己的 `src/hook.ts` + `src/install/hooks.ts` 实现了可选坑警示：

- `manifest.ts` — 类型定义（原样复制）
- `registry.ts` — TargetAdapter 契约 + 调度（原样复制）
- `cli.ts` — CLI 骨架（添加 remme 扩展命令：init/reindex/status/restore）
- `wizard.ts` — 交互式向导（原样复制）
- `config.ts` — 配置系统（原样复制）
- `mcp-runtime.ts` — stdio MCP server（原样复制）
- `paths.ts` — 路径解析（原样复制）
- `safe-fs.ts` — 安全文件操作（原样复制）
- `doctor-runtime.ts` — 诊断检查（简化，添加 remme 特有检查：SQLite/sqlite-vec/embedding 模型）

**不需要的文件**：
- `hook-runtime.ts` — 未移植；remme 的 hook 入口是独立的 `src/hook.ts`（打包为 `dist/hook.js`）
- `hooksettings.ts` — 未移植；hook 配置合并在 `src/install/hooks.ts`

### 阶段 2：业务层实现

- `src/plugin/manifest.ts` — remme 身份声明（见上文）
- `src/plugin/tools.ts` — MCP 工具定义（规划 11 个：search/write/update/promote/link/read/list/restore/import/import_status/import_rollback；当前实现位于 `src/tools.ts`）
- `src/install/targets.ts` — 适配器注册（23 个，已完成）
- native / skill / plugin 适配器：已完成（9 + 4 + 10）
- `src/install/shared.ts` — 共享 helpers

### 阶段 3：核心功能实现

- `src/database.ts` — SQLite + sqlite-vec + FTS5
- `src/embedding.ts` — Transformers.js embedding
- `src/search.ts` — hybrid search 管线
- `src/chunker.ts` — Markdown 分块 + frontmatter 解析
- `src/backup.ts` — 备份和恢复（实际集成在 `database.ts` 中，无独立文件）

### 阶段 4：构建和测试

- `build.mjs` — esbuild 打包 + 身份文件生成 + skill 同步
- `tests/` — node:test 测试套件

## 测试策略

### 适配器测试

每个适配器用 `spawn` 执行 built CLI，用 fake home 目录（`TMPDIR/remme-test-home/`），验证：
- 安装后配置文件包含正确条目
- 重复安装幂等
- 卸载后配置文件恢复原状
- marker 检查：用户文件不被触碰

`has(id)` self-skip：测试检测当前环境是否有对应 agent，没有则跳过（如没有 Cursor 就跳过 cursor 测试）。

### 框架层测试

- `config.ts`：优先级解析（env > project > global > default）
- `registry.ts`：installAll/uninstallAll 聚合、隔离失败
- `safe-fs.ts`：marker 检查、备份、幂等
- `mcp-runtime.ts`：JSON-RPC 协议、tools/list、tools/call

## 与 SPEC.md 的关系

本文档是 SPEC.md 的扩展，专注于"全平台插件适配"层面。SPEC.md 定义 remme 的核心功能（记忆存储、搜索、embedding），本文档定义目标适配架构和当前/后续平台范围。23 个目标均已实现；实机验证范围见 README 平台表。

SPEC.md 中的配置系统（`~/.remme/config.json`）与本适配框架的配置系统统一：manifest.config 声明字段，`config.ts` 处理优先级，CLI 的 `config get/set` 命令操作。

SPEC.md 中的 CLI 命令（`remme init`、`remme reindex`、`remme status`、`remme restore`）作为 `bizCli` 扩展挂载到框架 CLI 骨架上。
