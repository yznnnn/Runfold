# MCP 与 Skill 管理设计

本文记录 code-server 原生 Agent 的 MCP 管理与 Skill 管理设计，以及首期内置能力：`websearch` MCP 服务和 `windows-shell` Skill。

## 目标与范围

- **MCP 管理**：支持用户级 MCP 服务器配置（stdio），统一完成连接、工具发现、工具适配、审批策略与生命周期管理；内置免 API Key 的 `websearch` 多引擎搜索服务作为管理样例与联网搜索兜底。
- **Skill 管理**：支持内置 / 用户 / 项目三类目录扫描，解析 `SKILL.md` 元数据，按渐进式披露把技能摘要与触发钩子注入系统提示词，通过 `load_skill` 工具按需加载正文和附带资源。
- **单一事实来源**：Windows 环境规则全部放在 `windows-shell` Skill 中，系统提示词只保留由 Skill 元数据生成的触发钩子，不再重复具体规则。
- **首期范围外**：Streamable HTTP MCP 传输、OAuth、MCP resources/prompts、Skill 打包安装与市场、Skill 脚本自动执行、MCP 工具搜索（工具数量过大时的渐进发现）。

## 一、MCP 管理

### 配置与作用域

用户级配置统一保存在 `<globalStorage>/settings.json` 的 `mcp` 域：

```json
{
  "mcp": {
    "servers": {
      "websearch": {
        "builtin": true,
        "enabled": true,
        "description": "内置多引擎联网搜索（免 API Key）"
      },
      "my-server": {
        "enabled": true,
        "command": "npx",
        "args": ["-y", "some-mcp-server"],
        "env": {},
        "cwd": "",
        "timeoutMs": 60000
      }
    }
  }
}
```

- 首期只实现 **stdio** 传输：`command` + `args` + 可选 `env` / `cwd` / `timeoutMs`。
- 内置服务器由宿主自动注入并解析为 `process.execPath dist/servers/websearch.js`，用户在管理界面只能启用/禁用，不能修改命令。
- 自定义服务器从管理界面以 JSON 对象编辑保存；名称需满足 `[A-Za-z0-9_-]+`。
- 外部 MCP 服务器在 code-server 主机上启动子进程，默认所有工具调用都需要用户审批；内置服务器可信，且工具声明 `readOnlyHint`，默认免审批。
- 项目级 `.mcp.json` 自动发现与审批、Streamable HTTP、`${VAR}` 环境变量展开留待后续阶段。

### 客户端与协议

最小 stdio JSON-RPC 客户端（零第三方依赖）：

1. 父进程 `spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] })`，按行读取 stdout；stdout 只解析 JSON-RPC 消息，stderr 写入 Output 面板。
2. 使用 `initialize`（`protocolVersion: "2025-11-25"`）→ `notifications/initialized` 握手，再调用 `tools/list`（支持 `nextCursor` 分页）。
3. `tools/call` 按调用超时；`AbortSignal` 触发时尝试发送 `notifications/cancelled` 并结束等待。
4. 扩展停用时关闭 stdin，短暂等待后结束子进程（Windows 使用 `taskkill /T /F` 结束进程树）。
5. 2026-07-28 无状态协议（`server/discover`）作为后续兼容项，当前以 2025-11-25 握手覆盖主流服务器。

### 工具暴露与命名

工具适配（名称规范化、schema 归一化、结果格式化与 `ToolDefinition` 组装）集中在 `src/mcp/tool-adapter.ts`，`McpManager` 只负责连接生命周期、工具定义收集与状态查询，适配层可离线单测。

- 对外工具名：`mcp__<server>__<tool>`，非法字符替换为 `_`，超过 64 字符时截断并追加短哈希。
- 描述保留服务器原始工具描述，并标注 MCP 服务器名称。
- `inputSchema` 适配：
  - 根必须是 `object`，缺失 `properties` 时补 `{}`；
  - 移除 `$schema`；
  - 无法识别的根结构降级为空对象 schema 并记录日志。
- 结果映射：
  - `content[]` 中 `text` 拼接为文本，`image` 转为 `data:` URL 作为 `ImageAttachment` 返回；
  - `isError: true` 映射为 `ok: false`，让模型可自我纠正；
  - 最终文本超过 60000 字符时截断；
  - JSON-RPC 错误作为工具失败返回。
- 会话中内置 `web_search` 与内置 `websearch` MCP 搜索互斥：检测到启用且已连接的 MCP 搜索工具时隐藏内置 `web_search`，保留内置 `web_fetch`（其 URL 白名单会自动认可 MCP 搜索结果中的 URL）。

### 生命周期

- `McpManager` 在扩展初始化时加载配置并连接启用服务器，保存每个服务器的状态（`disabled` / `connecting` / `connected` / `error`）与最近错误。
- 管理器持有的连接由所有会话共享；配置变更后重建连接，并通过回调刷新各会话的可用工具与系统提示词。
- 连接失败不影响扩展与其他服务器运行，管理界面展示错误信息。

## 二、Skill 管理

### 目录与优先级

| 来源 | 目录 | 默认状态 |
| --- | --- | --- |
| 内置 | `<extensionUri>/skills/<name>/SKILL.md` | 启用 |
| 用户 | `<globalStorage>/skills/<name>/SKILL.md` | 启用 |
| 项目 | `<workspace>/.claude/skills`、`.agents/skills`、`.github/skills` | 禁用，需用户启用（视为批准） |

- 同名冲突按 项目 > 用户 > 内置 覆盖，管理界面标明来源。
- 状态保存在 `<globalStorage>/settings.json` 的 `skills` 域：`disabled` 记录禁用项，`approved` 记录已启用的项目级技能，键为 `<source>:<name>`。
- 扫描只接受目录下存在 `SKILL.md` 的项；解析失败或字段不合法的技能跳过并在管理界面展示错误。

### SKILL.md 格式

必填 frontmatter：

- `name`：小写字母、数字、连字符，≤64，需与目录名一致；
- `description`：非空，≤1024，第三人称说明「做什么 + 何时使用」。

宿主扩展字段（与 Agent Skills 的 `metadata` 约定兼容）：

```yaml
---
name: windows-shell
description: 在 Windows 上执行命令、编写 cmd/PowerShell 脚本或排查编码、引号、路径、进程与端口问题时使用。
platforms: [windows]
metadata:
  prompt-hook: 在 Windows 上调用 run_command 之前，必须先调用 load_skill("windows-shell") 并遵循其中的规则。
---
```

- `platforms`：可选，`windows` / `macos` / `linux`；与宿主平台不匹配时该技能不出现在提示词、工具加载结果中，管理界面标记为不适用。
- `metadata.prompt-hook`：可选，启用且平台匹配时注入系统提示词的触发钩子；规则正文仍只存在于 Skill 文件中。
- 正文建议 ≤500 行，详细资料放 `references/` 按需读取。

### 渐进式披露与工具

- 系统提示词只注入已启用且平台匹配的技能：`name`、`description` 与触发钩子，并提示模型「任务匹配时先用 `load_skill` 加载正文」。
- 动态注入 `load_skill` 工具：
  - `load_skill({ name })`：返回 `SKILL.md` 正文与附带文件列表；
  - `load_skill({ name, file })`：读取技能目录内文件（限制在技能目录内、禁止路径穿越，单文件上限 64KB）。
- **手动调用**：在输入框输入 `/技能名` 或 `/技能名 任务描述`（例如 `/windows-shell 查看端口占用`），Webview 在输入 `/` 时展示可用技能建议；宿主侧在发给模型前确定性地加载该技能正文并拼入用户请求，不依赖模型自行判断触发；仅输入 `/技能名` 时要求模型确认已加载并等待后续指令。
- 技能变更（启用/禁用/新增）后刷新各会话系统提示词、工具列表与输入框技能建议。

### 首期内置 Skill：windows-shell

- 位置：`packages/vscode-extension/skills/windows-shell/`。
- 内容：
  - `SKILL.md`：决策流程（优先文件工具 → 简单 cmd → PowerShell 脚本）与高频硬规则；
  - `references/cmd-vs-powershell.md`：常见任务在 Linux / cmd / PowerShell 下的写法对照；
  - `references/scripting-patterns.md`：引号、编码/BOM、HTTP、JSON、进程、端口、后台启动等可用模板。
- 迁出规则：
  - `describeRuntimeEnvironment` 仅保留操作系统、工作区根目录、shell 类型与端口占用等事实；
  - 原 Windows 硬规则（cmd 非 bash、无 `wmic`、cmd 引号、PowerShell 编码、先探测命令）以及系统提示词里的 Windows 端口检查命令全部迁入 Skill；
  - 系统提示词通过 `metadata.prompt-hook` 强制模型在 Windows 调用 `run_command` 前加载 Skill。
- 评测集：`evals/windows-skill/tasks.mjs` 定义 12 个固定任务（列出 .log、环境变量、CPU 核心数、端口 PID、含空格与 `&` 路径、行数统计、内容检索、PowerShell HTTP、含中文 .ps1、JSON 字段、`where node`、结束进程），`pnpm run eval:windows-skill` 对比禁用/启用 Skill 的任务成功率、首次成功率、命令次数与错误类型，报告写入 `docs/windows-skill-eval.md`。

## 三、内置 websearch MCP 服务

参考 AgentHub `apps/web-search-mcp` 的免 Key 多引擎实现，按本项目约束精简为单文件 stdio 服务（构建产物 `dist/servers/websearch.js`），仅提供 `search` 工具；`fetch` 继续使用内置 `web_fetch`。

### 引擎与回退顺序

- 中文查询：360 搜索、Bing HTML、Bing RSS 并发查询（配置代理时额外加入 DuckDuckGo Lite）；非中文查询：Bing HTML、Bing RSS（配置代理时加入 DuckDuckGo Lite）。
- 多引擎结果按轮询合并，按规范化 URL 去重（去掉 hash、常见跟踪参数与末尾斜杠），记录来源引擎；单个引擎失败不影响其他引擎，全部失败返回聚合错误。
- 单引擎独立超时（默认 8 秒，可用 `SEARCH_TIMEOUT_MS` 覆盖）；失败或解析为空时跳过该引擎。
- 慢引擎提前返回：首个引擎返回有效结果后启动宽限计时（默认 1000ms，可用 `SEARCH_EARLY_RETURN_MS` 覆盖），宽限期结束仍未返回的引擎会被中止（AbortSignal 取消 fetch / HTTP 请求 / 代理隧道），直接使用已返回引擎的结果合并去重。
- 查询规范化：NFKC、去零宽字符、合并空白、去除尾部标点；内存 LRU 缓存（5 分钟 TTL、最多 50 条），相同规范化查询且相同条数/代理模式直接命中缓存。
- 结果条数默认 5，限制 1–10；摘要截断；输出为编号纯文本（标题、URL、摘要与多引擎来源标签）。
- 代理：配置 `SEARCH_PROXY_URL=http://host:port` 后，360 与 DuckDuckGo 通过 HTTP CONNECT 隧道访问（纯 Node 内置模块实现，零依赖，支持代理 Basic 认证）；Bing 保持直连。内置服务器的环境变量可在 `<globalStorage>/settings.json` 的 `mcp.servers.websearch.env` 中配置。
- 解析函数与合并/缓存逻辑拆分为纯函数，离线 fixture 测试位于 `packages/vscode-extension/test/websearch-fixtures.test.mjs`（`pnpm run test:websearch`，共 10 项），覆盖 Bing HTML/RSS、360、DuckDuckGo Lite、GBK 解码、查询规范化、合并去重、缓存命中与慢引擎提前返回取消。
- 实测效果：本地 CONNECT 代理下存在一个挂起引擎时，单次搜索耗时从约 8.0 秒降至约 1.4 秒，仍返回 360 / Bing / Bing RSS 三路结果；同一提示词“请联网搜索 Model Context Protocol 最新规范版本并附来源链接”的端到端会话从优化前的 11 步骤 / 23 次工具调用 / 14 次搜索 / 153 秒降至 7 步骤 / 13 次工具调用 / 9 次搜索 / 22.2 秒。
- 安全：只请求固定搜索引擎域名，不抓取任意 URL；查询词会发送给对应搜索引擎，不写入持久化文件。
- 已知限制：依赖搜索引擎 HTML 结构，可能受反爬、限流或页面改版影响，是 best-effort 兜底；可在后续通过适配器扩展 SearXNG 或其他免费 API。

### 工具定义

```json
{
  "name": "search",
  "title": "联网搜索",
  "description": "搜索公开网络，返回带标题、URL 和摘要的结果列表。适用于最新信息、版本发布、文档查询等。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "搜索关键词" },
      "count": { "type": "number", "description": "返回结果数量（1-10，默认 5）" }
    },
    "required": ["query"]
  },
  "annotations": { "readOnlyHint": true, "openWorldHint": true }
}
```

模型侧工具名为 `mcp__websearch__search`。

## 四、管理界面

侧栏会话视图标题栏的齿轮按钮打开设置抽屉，在「能力」Tab 中按「工具」「技能」「MCP」三个子 Tab 管理（MCP 服务器与 Skills 位于对应子 Tab）：

- **MCP 服务器**：展示名称、来源（内置/自定义）、状态、错误、工具列表；支持启用/禁用、刷新连接、编辑自定义服务器 JSON。
- **Skills**：展示名称、来源标签、描述、启用开关、平台不适用提示、解析错误；支持查看 `SKILL.md` 正文与资源文件列表、刷新扫描。
- 变更即时保存到统一 `settings.json` 的 `mcp` / `skills` 域，并通知所有已打开会话刷新工具与系统提示词。

## 五、系统提示词变化

- 新增可用技能区（名称 + 描述）与触发要求区（来自启用的 `prompt-hook`）。
- 新增 `load_skill` 工具说明（存在可用技能时）。
- 新增 MCP 工具说明与不可信数据提醒（存在 MCP 工具时）。
- 联网搜索相关表述从仅 `web_search` 扩展为「内置 web_search 或 MCP 搜索工具」。
- Windows 环境规则从系统提示词移除，仅保留运行环境事实。
