# 持久化（配置、凭据与会话历史）

本文约定 Runfold 的本地持久化方案：所有用户配置、状态与凭据统一收拢到扩展专属数据目录下的单个 `settings.json`（按域组织），会话历史、技能包与可再下载资源分目录存放。

> 状态：已实现。会话的 Turn / Step 结构以 [session-model.md](./session-model.md) 为准。

## 设计原则

1. **单一数据源、单一目录**：配置、状态、凭据统一保存在 `context.globalStorageUri/settings.json`，按 `models` / `speech` / `browser` / `mcp` / `skills` / `secrets` 分域；不再读写 `globalState` 与 `secrets`（仅迁移时一次性读取旧数据）。
2. **不放进扩展安装目录**：`context.extensionUri` 会在扩展升级时被覆盖，只用于存放构建产物与静态资源。
3. **单文件内做好域管理**：所有域由唯一的 `SettingsStore` 写入方持有，内存缓存 + 串行写队列 + 原子落盘，避免多个文件/多个写入者互相覆盖。
4. **二进制与大文件不进 JSON**：技能包位于 `skills/`，本地模型等资源位于 `resources/`，会话历史位于 `sessions/`（append-only JSONL）。
5. **崩溃安全**：`settings.json` 与索引使用「同目录临时文件 + `rename`」原子替换，JSONL 追加写入并容忍不完整的最后一行。
6. **不进入工作区与 Git**：数据位于 code-server 服务端用户数据目录，天然按用户隔离，不污染仓库。
7. **不持久化临时状态**：系统提示词（含日期与运行环境）、待审批请求、流式游标、正在执行的工具、`busy` 状态都只存在于运行时。

## 目录布局

```text
<globalStorageUri>/
├─ settings.json                         # 唯一用户数据文件：配置 + 状态 + 凭据（按域组织）
├─ skills/                               # 用户级技能包
│  └─ <skill-name>/SKILL.md
├─ resources/                            # 可重新下载 / 体积较大的运行资源
│  └─ speech-models/sense-voice-int8/    # 本地语音模型（默认目录）
└─ sessions/
   └─ <workspace-key>/                   # 按工作区隔离
      ├─ index.json                      # 会话索引（列表摘要）
      ├─ <session-id>.jsonl              # 单会话事件日志（追加写）
      └─ <session-id>.assets/            # 该会话的图片附件
         └─ <asset-name>
```

- `globalStorageUri` 是 VS Code / code-server 为扩展分配的数据目录。本机测试环境对应 `dev/windows/data/user-data/User/globalStorage/<扩展 id>/`（Linux 容器内为 `/home/coder/.local/share/code-server/User/globalStorage/<扩展 id>/`），首次写入时自动创建。
- 数据保存在服务端磁盘，浏览器刷新、断线重连、扩展宿主重启都不会丢失；换浏览器访问同一 code-server 看到的也是同一份数据。
- `settings.json` 同时包含凭据域，整文件按敏感文件对待（POSIX `0600`）；`resources/` 视为可清理缓存，不纳入配置备份。

### 工作区 key

会话按工作区隔离，目录名由工作区根目录生成：`<目录名>-<哈希前 8 位>`，例如 `code-server-agent-3f9a2c1b`。

- 规范化：`path.resolve(workspaceRoot)`，Windows 下计算哈希前先转小写；哈希为完整路径的 SHA-256 十六进制串。
- 目录名：取 basename，非法字符（非字母数字、`.`、`_`、`-`）替换为 `_`，小写并截断到 32 字符，为空时用 `workspace`。
- 未打开工作区时固定使用 `no-workspace`。

## settings.json（统一用户数据）

`settings.json` 是扩展唯一的用户数据文件（`schemaVersion: 4`），内部按域组织：

```json
{
  "schemaVersion": 4,
  "models": {
    "activeSourceId": "8f1c2d3e-...",
    "searchProvider": "deepseek",
    "sources": [
      {
        "id": "8f1c2d3e-...",
        "name": "MiniMax",
        "provider": "minimax",
        "baseUrl": "https://api.minimax.cn/v1",
        "model": "DeepSeek-Flash",
        "supportsVision": true,
        "contextWindow": 1048576,
        "updatedAt": 1766000000000
      }
    ]
  },
  "speech": { "language": "auto", "modelDir": "C:\\models\\sense-voice" },
  "browser": { "enabled": false },
  "mcp": {
    "servers": {
      "websearch": { "builtin": true, "enabled": true, "description": "..." }
    }
  },
  "skills": { "disabled": ["user:foo"], "approved": ["project:bar"] },
  "secrets": {
    "sourceApiKeys": { "8f1c2d3e-...": "sk-..." },
    "searchApiKey": "sk-...",
    "siwc": {
      "schemaVersion": 1,
      "extAgentHostId": "urn:uuid:...",
      "registration": { "clientId": "oaiapp_...", "email": "user@example.com", "subject": "..." },
      "credential": { "accessToken": "...", "refreshToken": "...", "expiresAt": 1800003600000 }
    }
  }
}
```

### models 域

- 支持多模型来源：`sources` 为来源列表，每个来源独立保存 `provider/baseUrl/model/supportsVision/contextWindow` 与展示名称 `name`；`activeSourceId` 指向当前使用的来源，对话回合按激活来源解析为 `AgentConfig`。
- 联网搜索（`searchProvider`）为全局设置，不随来源切换。
- 读取时逐字段校验；`supportsVision` 缺省 `true`（关闭时请求中图片被省略并替换为文本占位）；`contextWindow` 缺省 `128000`（合法范围 1024–2000000）。
- 文件不存在且没有可迁移的旧配置时，创建默认 Mock 来源并落盘，保证来源 id 稳定。

### speech 域

- `language` 为本地语音识别语言（`auto` / `zh` / `en`），`modelDir` 可选；缺省时使用 `<globalStorageUri>/resources/speech-models/sense-voice-int8/`。
- `modelDir` 只保存用户显式选择的自定义目录；恢复默认时删除该字段。

### browser 域

- `enabled` 为浏览器控制能力开关，缺省 `false`。

### mcp 域

- `servers` 保存内置 `websearch` 与自定义 MCP 服务器的 `command/args/env/cwd/timeoutMs` 等配置，归一化规则与旧 `mcp.json` 一致；读取时自动补齐内置服务器并忽略非法服务器名。
- 管理界面的配置导入/导出只操作自定义服务器，仍为独立 JSON 文本。

### skills 域

- `disabled` 记录禁用项，`approved` 记录已启用的项目级技能，键为 `<source>:<name>`。
- 技能包本体保存在 `<globalStorageUri>/skills/<name>/SKILL.md`。

### secrets 域

- `sourceApiKeys` 按来源 id 隔离保存模型 API Key，`searchApiKey` 为全局联网搜索 Key；某个 Key 未设置时省略对应项。
- `siwc` 保存 ChatGPT 订阅（SIWC）OAuth 的 host id、账号注册信息与 token 集合（结构来自 `@runfold/llm` 的 `SiwcStoreData`）：`extAgentHostId` 首次登录时生成；`registration` 登出后保留用于复用 `client_id` / `id_token_hint`；`credential` 缺失表示未登录；每次刷新获得的 access token、轮换后的 refresh token、过期时间与 scope 整体写回。
- 设置页只向 Webview 返回来源的 `hasApiKey` 与全局 `hasSearchApiKey` 布尔值，绝不回传 `secrets` 中的明文内容。
- 任何凭据（API Key、OAuth token、ID token）不得出现在 Output 日志、调试提示词输出、错误信息、HTML 导出内容中；`id_token_hint` 仅发送给 OpenAI 授权端点。

### 写入与并发

- 所有域由 [settings-store.ts](../packages/vscode-extension/src/settings-store.ts) 的 `SettingsStore` 唯一持有：首次读取时迁移/加载到内存，之后各业务模块通过 `read()` 获取副本、通过 `update(mutate)` 提交修改。
- `update` 串行执行：复制当前状态 → 在副本上修改 → 「同目录临时文件 + `rename`」原子落盘 → 替换内存状态。写入失败时内存状态不变，不会出现半个 JSON。
- 单进程内所有域共享同一写队列，因此模型来源保存、MCP 开关、技能状态、SIWC token 刷新等不会互相覆盖。
- POSIX 上将 `settings.json` 权限设为 `0600`（`chmod` 失败只记录日志）；Windows 依赖用户目录 ACL，不做额外加密。
- 已知限制：多窗口同时打开同一 code-server 时各扩展宿主持有独立内存缓存，`settings.json` 以最后一次原子写入为准；后续如出现冲突再引入版本号/锁或合并策略。
- 文档与 README 中需提示：`settings.json` 含明文凭据，共享服务器、备份或打包数据目录时注意保护。

### 旧数据一次性迁移

仅当 `settings.json` 不存在或不是 `schemaVersion: 4` 时执行，迁移完成后原子写入 v4；`settings.json` 已是 v4 时完全忽略旧来源并尽力清理遗留的旧文件。

- **旧 settings.json**：`schemaVersion: 1` 的平铺字段或 v2/v3 的多来源字段归一化为 `models` 域并补齐 `speech`；旧 `disableCopilotChat` 字段在迁移时清理，记录其值供启动时把 `chat.disableAIFeatures` 恢复为 `false`。
- **globalState**：旧 `settings.json` 不存在时读取 `globalState["runfold.config"]`，迁移成功后删除该键；删除失败只记录日志。
- **credentials.json**：存在时读取 v1 扁平 `apiKey` / v2 `sourceApiKeys` 合入 `secrets`；不存在时读取 `context.secrets` 中的两个旧 Key（`runfold.apiKey`、`runfold.searchApiKey`），任一存在即合入并在写盘成功后删除旧条目。写入 `settings.json` 失败时保留旧数据，下次启动重试。
- **siwc.json / mcp.json / browser.json / skills.json**：按各自归一化规则合入 `secrets.siwc` / `mcp` / `browser` / `skills` 域。
- **语音模型目录**：旧 `<globalStorageUri>/speech-models/` 在 `resources/speech-models/` 不存在时整体 `rename` 为 `resources/speech-models/`；`speech.modelDir` 指向旧默认目录时清除并回退到新默认目录。
- 写盘成功后删除已迁移的旧数据文件（`credentials.json`、`siwc.json`、`mcp.json`、`browser.json`、`skills.json`）与旧 `globalState` / `secrets` 条目；删除失败只记录日志，不影响使用。

## 会话存储

### index.json

```json
{
  "schemaVersion": 1,
  "workspaceRoot": "C:\\Users\\<user>\\project\\code-server-agent",
  "activeSessionId": "8f1c2d3e-...",
  "sessions": [
    {
      "id": "8f1c2d3e-...",
      "title": "帮我看下这个文件",
      "createdAt": 1766000000000,
      "updatedAt": 1766000012000,
      "model": "deepseek-chat",
      "stepCount": 3
    }
  ]
}
```

- 只保存列表展示需要的摘要，不保存消息内容；会话总数可能很多时列表加载只读此文件。
- `sessions` 按 `updatedAt` 降序。
- `title` 新建会话时先写入首条用户消息的摘要（合并空白、截断到 40 个字符，空内容用「新会话」）；OpenAI 兼容模式下随后异步调用当前配置模型生成简洁标题并覆盖默认标题，不阻塞对话；Mock 模型、请求失败、超时或空响应时保留默认摘要。重命名只修改索引，不重写会话日志；用户手动重命名优先于生成结果（写回前校验当前标题仍为默认摘要，避免覆盖）。
- `activeSessionId` 记录上次打开的会话；缺失或指向不存在的会话时回退到最近更新的会话，空工作区为 `null`。
- `stepCount` 为已落盘的 Step 事件数；`model` 取最近一个 `turn_end.meta.model`。
- 更新时机：会话首次收到用户输入、Turn 结束、切换会话、重命名、删除。索引采用原子写入。
- 索引不是唯一数据源：缺失或损坏时扫描该工作区下所有 `*.jsonl` 重建（标题回退为首条 `user` 内容的摘要，时间取事件时间戳，Step 数计数，模型取最后一个 `turn_end`），重建后原子写回；模型生成或手动重命名的标题仅保存在索引中，索引损坏重建时会退回首条消息摘要。

### `<session-id>.jsonl`

- `session-id` 使用 `crypto.randomUUID()`，全局唯一，跨工作区不冲突。
- 每行一个 JSON 对象，单行序列化（不换行）；UTF-8；第一条记录固定为会话头，之后按发生顺序追加。
- 所有时间字段均为毫秒级 Unix 时间戳（number）。

#### 会话头（第一行）

```json
{"type":"session","schemaVersion":2,"id":"8f1c2d3e-...","workspaceRoot":"C:\\Users\\<user>\\project\\code-server-agent","createdAt":1766000000000}
```

- 会话文件在首次真正发送用户输入时才创建（新会话但未发言不落盘），头部只写一次、不修改。
- `schemaVersion` 为 2 起，工具调用拆分为独立的 `tool_call` 记录且 `result` 为结构化对象；读取时仍兼容 `schemaVersion: 1`（`toolCalls` 内联在 `step` 中、`result` 为 JSON 字符串）的旧日志。
- 不存系统提示词：恢复会话时由扩展宿主按当前日期与运行环境重新生成，避免环境信息过期。

#### 用户消息 `user`

```json
{"type":"user","turnId":"t1","ts":1766000001000,"content":"帮我看下这个文件","images":[{"name":"shot.png","width":1536,"height":864,"asset":"c1a2b3d4e5f6a7b8c9d0e1f2.png"}]}
```

| 字段 | 说明 |
|---|---|
| `turnId` | 会话内递增的 Turn 标识，如 `t1`、`t2`；同时作为该 Turn 对应助手消息的标识 |
| `ts` | 用户提交时间 |
| `content` | 用户输入文本，可能为空串（仅图片） |
| `images` | 可选；`name` 为原始文件名（展示用），`width`/`height` 为归一化后的像素尺寸（可选，旧日志无此字段），`asset` 为 `.assets/` 下的纯文件名 |

- 在 Turn 开始时立即追加，图片同步解码写入 `.assets/`。

#### Step `step`

```json
{
  "type": "step",
  "turnId": "t1",
  "index": 0,
  "startedAt": 1766000001100,
  "endedAt": 1766000003200,
  "reasoning": "先读取文件确认内容。",
  "content": "我先读取一下文件。",
  "usage": {
    "promptTokens": 100,
    "completionTokens": 20,
    "reasoningTokens": 10,
    "cachedTokens": 0
  }
}
```

| 字段 | 说明 |
|---|---|
| `turnId` / `index` | 所属 Turn 与该 Turn 内从 0 递增的 Step 序号 |
| `startedAt` / `endedAt` | Step 起止时间；`endedAt` 用于恢复界面上的步骤耗时 |
| `reasoning` | 思考内容，可为空串或省略 |
| `content` | 正文内容，可为空串或省略 |
| `toolCalls` | v2 不再写入；仅旧版日志内联存在，读取时与新格式合并为同一结构 |
| `usage` | 可选；该 Step 的 token 用量 |
| `generationMs` | 可选；模型请求耗时（毫秒，从 Step 开始到收到 `step_usage`，不含后续工具执行时间），用于统计平均输出 token 速度 |
| `interrupted` | 可选布尔值；`true` 表示被中止或出错的未完成 Step，见下文 |

#### 工具调用 `tool_call`

每个工具调用单独一行，紧跟在其所属 `step` 记录之后，通过 `turnId` + `stepIndex` 关联：

```json
{"type":"tool_call","turnId":"t1","stepIndex":0,"id":"call_abc","name":"read_file","arguments":{"path":"README.md"},"status":"done","result":{"content":"...","totalLines":10,"truncated":false},"startedAt":1766000002100,"endedAt":1766000003100}
```

| 字段 | 说明 |
|---|---|
| `turnId` / `stepIndex` | 所属 Turn 与 Step 序号，读取时据此合并回 `step.toolCalls[]` |
| `id` / `name` / `arguments` | 与模型返回的 `ToolCall` 一致 |
| `status` | `"done"` 或 `"error"`（含审批被拒绝、工具执行失败、未知工具） |
| `result` | **结构化对象**（如 `{ exitCode, stdout, stderr, timedOut }`），不再二次转义为 JSON 字符串；回放与模型上下文按 JSON 文本还原，非 JSON 文本原样保留。旧版 `schemaVersion: 1` 中为字符串 |
| `images` | 可选；工具返回的图片资产引用（如 `read_file` 读取图片文件），结构同 `user.images`（`name` / `width` / `height` / `asset`） |
| `startedAt` / `endedAt` | 可选；工具执行起止时间，用于恢复界面耗时展示 |

写入规则：

- 流式期间只在内存累积，**Step 结束时**才追加一条 `step` 记录；`v2` 不再把 `toolCalls` 内联写入 `step`，而是在同一批追加中为每个工具调用各写一条 `tool_call` 记录。不保存 `reasoning_delta` / `text_delta`。
- 正常完成的 Step 不写 `interrupted`。落盘时机为：下一个 `assistant_start` 到达时落盘上一个 Step；`done`（`completed`）到达时落盘最后一个 Step。
- `aborted` / `error` 时，若当前 Step 已有累积内容或工具记录，追加一条 `interrupted: true` 的 Step 仅用于界面还原，不参与模型上下文重建（原因见「恢复与回放」）。
- 没有任何内容、正文与工具调用的空 Step 不落盘。
- 工具结果保存模型可见的完整内容；界面 12000 字符截断（`MAX_UI_TOOL_RESULT`）只发生在展示层，不写回日志。
- 读取时若 `tool_call` 找不到所属 Step（`turnId` + `stepIndex` 不匹配）或字段非法，跳过该记录并记录日志；仍兼容旧版内联在 `step.toolCalls[]` 中的字符串 `result`。

#### Turn 结束 `turn_end`

```json
{"type":"turn_end","turnId":"t1","ts":1766000004000,"finishReason":"completed","meta":{"model":"deepseek-chat","elapsedMs":3000,"timestamp":1766000004000}}
```

| 字段 | 说明 |
|---|---|
| `turnId` / `ts` | 所属 Turn 与结束时间 |
| `finishReason` | `"completed"` \| `"aborted"` \| `"error"`，与 `session-model.md` 的 Turn 终点一致 |
| `error` | 可选；`finishReason: "error"` 时的错误信息，用于恢复助手消息内的错误展示 |
| `meta` | 可选；`TurnMeta`（模型名、本轮耗时、结束时间戳） |

- 每个已开始的 Turn 最终都应有一条 `turn_end`（包括中止与错误）。
- 读取时遇到未知 `type`、未知字段或缺失的可选字段一律忽略；`schemaVersion` 高于当前支持的版本时仅记录警告并尽力只读解析，不覆盖原文件。

### 附件 `.assets/`

- 文件名为**内容寻址**：二进制内容 SHA-256 前 24 位十六进制 + 按文件头字节识别的格式扩展名（如 `c1a2b3d4e5f6a7b8c9d0e1f2.png`），白名单为 png / jpg / jpeg / webp / gif；同一张图片（压缩结果一致）在会话内只落盘一次。
- 用户提交与工具返回图片时把 `ImageAttachment.dataUrl` 解码为二进制写入（落盘不再信任 data URL 声明的 MIME，以文件头字节为准）；事件中只记录引用，不写入 data URL。
- 读取图片时校验 `asset` 不含路径分隔符和 `..`，仅允许读取本会话 `.assets/` 下的文件；文件缺失时跳过该图片并记录日志，不阻断会话加载。
- 删除会话时连同 `.assets/` 目录一起删除。

## 写入顺序与崩溃恢复

```text
用户提交
  → 写附件（若有）
  → 追加 user 事件
  → 更新 index（首次创建会话条目、标题、activeSessionId）
  → 模型流式输出（仅内存）
  → Step 完成 → 追加 step 事件
  → …后续 Step…
  → 追加 turn_end 事件
  → 更新 index（updatedAt、model、stepCount）
```

- 单会话的写操作（附件写入、事件追加、索引更新）按顺序串行排队，不阻塞 Agent 循环。
- 事件追加使用 `appendFile`，每条记录以 `\n` 结尾；不要求逐条 fsync。
- 读取 JSONL 时：
  - 最后一行解析失败（通常是写到一半崩溃）直接丢弃；
  - 中间行解析失败跳过并记录日志，继续解析后续记录。
- 崩溃最多丢失当前未结束的 Step 与其后的 `turn_end`：已开始的 Turn 若缺少 `turn_end`，恢复时按中断 Turn 处理（不显示轮次元信息，界面不处于 streaming 状态）。
- 同一窗口内由扩展宿主串行写入；多窗口同时打开同一工作区时，不同会话文件互不影响，`index.json` 以最后一次原子写入为准，后续如出现冲突再引入锁或合并策略。

## 恢复与回放

持久化日志同时是界面展示与模型上下文的唯一来源，不在日志之外另存第二份消息列表。

### 重建模型上下文（`AgentSession`）

加载会话时先重置会话，再按日志顺序重建 `ChatMessage[]`，系统提示词始终使用扩展宿主当前生成的版本并置于首位：

| 日志记录 | 重建结果 |
|---|---|
| `user` | `role: "user"` 消息，`content` 取自记录；图片从 `.assets/` 读回并转成 data URL 放入 `images` |
| `step`（非 `interrupted`） | `role: "assistant"` 消息，含 `content`、`reasoning`（非空时）、`toolCalls`（非空时） |
| `step.toolCalls[]`（读取时由 `tool_call` 记录或旧版内联合并而来） | 每个调用对应一条 `role: "tool"` 消息，`toolCallId` / `toolName` 取自调用，`content` 为 `result`（结构化结果按 JSON 文本还原）；若调用带 `images`，在该 Step 的全部 `tool` 消息之后追加一条合成 `role: "user"` 消息，`images` 从 `.assets/` 读回，`content` 由 `buildToolImageMessageContent` 生成 |

- 工具结果消息紧跟在其所属 assistant 消息之后，顺序与 `toolCalls` 一致。
- `reasoning` 原样保留到 `ChatMessage.reasoning`，满足 DeepSeek 等模型带工具调用时回传 `reasoning_content` 的要求。
- **`interrupted: true` 的 Step 不进入模型上下文**：中止可能发生在多个工具调用之间，此时 assistant 的 `toolCalls` 与已产生的 tool 结果并不完整，直接回放会产生缺少配对的非法消息。被中止的 Turn 在模型上下文中退化为「只有用户消息、没有回复」，与用户实际没有收到完整回复一致。
- 会话头中的 `workspaceRoot` 仅供展示与索引重建，不改变当前工作区；切换工作区后从对应 `<workspace-key>` 目录加载。
- `AgentSession` 需要提供从历史消息恢复的入口（如 `hydrate(history: ChatMessage[])`），行为等价于：清空 `messages`，写入当前系统提示词，再按上表顺序追加历史消息。

### 重建界面状态

Webview 不再自行从 `setState` 恢复消息，而由扩展宿主在初始化或切换会话时下发日志记录（或等价的快照），按 Turn 聚合还原：

| 日志记录 | 界面结构 |
|---|---|
| `user` | `UiUserMessage`：`content`、`images`（读取附件还原 data URL）、`timestamp = ts` |
| `step` | 当前 Turn 的 `UiAssistantStep`：`reasoning`、`content`、`usage`、`startedAt` / `endedAt` |
| `step.toolCalls[]`（读取时由 `tool_call` 记录或旧版内联合并而来） | `UiToolCall`：`callId = id`、`name`、`argsText` 由 `arguments` 格式化、`status` 映射为 `done` / `error`、`result`（结构化结果按 JSON 文本还原）、`images`（附件还原为 data URL）、起止时间 |
| `turn_end` | 该 Turn 助手消息的 `meta`、`error`；关闭 streaming 状态 |

- 会话累计统计（回合数、总/输入/输出及缓存与思考明细、平均生成速度）由各 Step 的 `usage`、`generationMs` 与 `turn_end` 数量直接汇总，无需额外持久化；旧日志缺少 `generationMs` 时，对无工具调用的 Step 回退使用 `endedAt - startedAt` 估算生成耗时。
- 被中止且没有任何正文与工具调用的 Turn 沿用 `session-model.md` 的展示规则（补「（已停止）」占位）；被中止但已有部分内容的 Step 以非 streaming 状态展示已保存内容。
- 恢复后的会话再次发送消息时，新 Turn 的 `turnId` 在会话内已有最大值基础上递增，Step `index` 在每个 Turn 内从 0 重新计数。

## 界面结构与前后端协作

界面布局：

- **左侧 Runfold 面板**：只包含一个「会话历史」视图，列出当前工作区的会话（已打开标签的会话带蓝点，当前活跃标签高亮），支持点击打开、行内重命名与两步确认删除；视图标题栏的 `+` 新建会话、地球打开浏览器、齿轮图标打开全高设置抽屉（「模型」「能力」两个 Tab，能力 Tab 内再分「工具」「技能」「MCP」三个子 Tab，支持 ESC 或点击遮罩关闭）。
- **中间编辑器区**：每个会话是一个普通 `WebviewPanel` 编辑器标签，可并排、拆分、关闭；标签标题与会话标题同步；通过 `WebviewPanelSerializer` 在刷新或重连后恢复打开的标签。
- **右侧栏**：不再由 Runfold 占用，归还给 GitHub Copilot Chat；扩展不再写入 `chat.disableAIFeatures`，并清理旧版本留下的禁用状态。

扩展宿主按 `sessionId` 持有会话运行时（`SessionRuntime`：独立的 `AgentSession`、运行状态、中止控制器与待审批队列），多个标签可以各自独立运行与审批；事件、审批与通知按面板路由。会话状态的唯一权威仍是扩展宿主，Webview 只负责展示与发送操作指令。

| 操作 | 行为 |
|---|---|
| 会话历史 `init` | 读取工作区索引，通过 `session_list` 下发会话列表、已打开标签 `openIds` 与当前活跃 `activeId` |
| 会话标签 `init` | 扩展宿主创建/恢复该 `sessionId` 的运行时并从日志恢复模型上下文，向面板下发 `init`、`session_loaded` 与 `balance` |
| 新建会话 | 视图标题栏 `+` 或历史视图 `new_session` 创建新会话 id 并打开空标签；新会话首次发言前不写入 `index.json` 与 JSONL |
| 打开会话 | 历史项派发 `open_session`：若标签已存在则 `reveal` 聚焦，否则新建编辑器标签并加载日志 |
| 发送首个用户输入 | 若为空会话，追加会话头与首条 `user` 事件并创建索引条目，标签先显示首条消息摘要；OpenAI 兼容模式下异步调用当前模型生成标题，完成后更新索引、历史列表与已打开标签标题（15 秒超时，失败保留摘要） |
| 删除会话 | 若该会话正在运行则拒绝并提示；否则删除 `.jsonl`、`.assets/`、索引条目并关闭对应编辑器标签 |
| 重命名会话 | 仅更新索引中的 `title`，同步刷新历史列表与已打开标签标题 |
| 关闭编辑器标签 | 关闭不删除会话；若正在运行或等待审批，中止当前 Turn 并按 interrupted / aborted 落盘，随后释放运行时 |

消息协议：

- 侧栏（会话历史）与编辑器区设置面板 → 扩展：`init`、`new_session`、`open_session { id }`、`delete_session { id }`、`rename_session { id, title }`、`save_config { config }`、`siwc_login`、`siwc_logout`、`save_mcp_config`、`set_mcp_enabled`、`refresh_mcp`、`set_browser_enabled`、`set_skill_enabled`、`refresh_skills`、`read_skill`、`open_url`。
- 会话面板 → 扩展：`init`、`send_prompt`（`images` 为 Webview 归一化后的附件，含 `width`/`height`）、`approval_response`、`normalize_image_response`、`abort`、`export_html`、`open_url`。
- 扩展 → 侧栏与设置面板：`init`、`session_list { activeId, openIds, sessions }`、`config_saved`、`siwc_status`、`capabilities_snapshot`、`skill_content`、`notice`。
- 扩展 → 会话面板：`init`、`session_loaded { sessionId, events }`、`agent_event`（`tool_result` 可带 `images`）、`approval_request`、`approval_resolved`、`normalize_image_request`（`read_file` 读取图片时请求 Webview 用 canvas 归一化）、`balance`、`config_saved`、`notice`。
- 会话面板的 `vscode.setState({ sessionId })` 仅用于 `WebviewPanelSerializer` 恢复标签，不保存消息数组；历史/设置视图不保存界面状态。升级前旧 Webview 缓存中的消息不迁移，旧的 `globalState` / `secrets` 数据按前述迁移规则处理。

## 异常处理

- **写入失败不阻断对话**：会话持久化写入失败时记录到 Output 面板，并向 Webview 发送一次 `notice`（error 级别）提示，本次对话继续在内存中完成；后续写入继续尝试。`settings.json` 写入失败时 `SettingsStore` 不提交内存副本，错误向上返回给调用方。
- **读取损坏**：`settings.json` 解析失败时记录日志并按默认配置重新初始化（旧版独立凭据文件不存在时凭据视为未设置）；会话索引损坏时由该工作区 JSONL 重建。
- **凭据日志脱敏**：任何日志、错误消息、导出内容都不得包含 `settings.json` 的 `secrets` 域（或迁移时读取的旧凭据文件）中的值。
- **目录不存在**：写入前按需 `mkdir -p` 创建 `sessions/<workspace-key>`、会话 `.assets/`、`resources/speech-models/` 等目录。

## 实现映射

| 模块 | 位置 | 职责 |
|---|---|---|
| 日志记录类型 | [session-log.ts](../packages/agent-core/src/session-log.ts) | 会话头、`user`、`step`、`tool_call`、`turn_end` 与列表摘要等类型定义 |
| 通用存储工具 | [storage.ts](../packages/vscode-extension/src/storage.ts) | 原子写 JSON / 文件、容错读取、工作区 key 生成、文件名校验 |
| 统一设置存储 | [settings-store.ts](../packages/vscode-extension/src/settings-store.ts) | `settings.json`（schema v4）各域的加载、归一化、串行写队列、原子落盘与 `0600` 权限；旧分散文件 / `globalState` / `secrets` 的一次性迁移；旧 `speech-models/` 目录迁移；旧 Copilot Chat 配置清理 |
| 模型配置门面 | [config-store.ts](../packages/vscode-extension/src/config-store.ts) | 基于 `SettingsStore` 处理 `models` / `speech` / `secrets` 域：来源增删改切、全局设置、语音设置、`toPublicConfig` 凭据脱敏视图 |
| 能力域接入 | [mcp/config.ts](../packages/vscode-extension/src/mcp/config.ts)、[browser/settings.ts](../packages/vscode-extension/src/browser/settings.ts)、[skills/state.ts](../packages/vscode-extension/src/skills/state.ts)、[siwc-auth-service.ts](../packages/vscode-extension/src/siwc-auth-service.ts)、[llm/src/auth/siwc/store.ts](../packages/llm/src/auth/siwc/store.ts) | MCP、浏览器、技能状态、SIWC 凭据通过 `SettingsStore` 读写对应域；SIWC 由宿主注入 `SiwcCredentialStorage` 适配器，`@runfold/llm` 仍保留独立文件存储用于测试 |
| 会话存储 | [session-store.ts](../packages/vscode-extension/src/session/store/session-store.ts)、[log-format.ts](../packages/vscode-extension/src/session/store/log-format.ts)、[log-parser.ts](../packages/vscode-extension/src/session/store/log-parser.ts)、[replay.ts](../packages/vscode-extension/src/session/store/replay.ts)、[attachments.ts](../packages/vscode-extension/src/session/store/attachments.ts)、[session-index.ts](../packages/vscode-extension/src/session/store/session-index.ts) | 会话存储门面（写队列、JSONL 追加、`loadSession` 编排）；日志格式门面；JSONL 解析、记录归一化与兼容、标题与摘要；回放事件（附件还原为 data URL）与模型历史重建；内容寻址附件落盘/读取；`index.json` 加载、重建、排序与摘要更新 |
| 会话恢复 | [agent.ts](../packages/agent-core/src/agent.ts) | `AgentSession.hydrate()` 从历史 `ChatMessage[]` 恢复模型上下文；请求快照按视觉能力与最近图片上限治理 |
| 图片工具函数 | [image.ts](../packages/agent-core/src/image.ts) | 按字节识别格式、解析尺寸与 EXIF 方向、估算图片 token、工具图片说明文本 |
| 图片归一化 | [image.ts](../packages/webview/src/image.ts) | Webview canvas 压缩（长边 1568px / 1MB）、EXIF 纠正、透明垫白、内存缓存 |
| 扩展宿主接入 | [extension.ts](../packages/vscode-extension/src/extension.ts)、[extension-coordinator.ts](../packages/vscode-extension/src/extension-coordinator.ts)、[session/runtime/session-manager.ts](../packages/vscode-extension/src/session/runtime/session-manager.ts)、[session/runtime/session-runtime.ts](../packages/vscode-extension/src/session/runtime/session-runtime.ts)、[session/runtime/panel-host.ts](../packages/vscode-extension/src/session/runtime/panel-host.ts)、[session/runtime/message-router.ts](../packages/vscode-extension/src/session/runtime/message-router.ts)、[session/runtime/interactions.ts](../packages/vscode-extension/src/session/runtime/interactions.ts)、[session/run/prompt-runner.ts](../packages/vscode-extension/src/session/run/prompt-runner.ts)、[session/run/turn-recorder.ts](../packages/vscode-extension/src/session/run/turn-recorder.ts)、[webview-view-host.ts](../packages/vscode-extension/src/webview-view-host.ts) | 激活入口与组合根；多会话运行时、编辑器标签 `WebviewPanel` + Serializer、左侧历史/设置视图、事件边界落盘（`TurnRecorder`）、审批与会话管理 |
| Webview UI | [App.tsx](../packages/webview/src/App.tsx)、[apps/](../packages/webview/src/apps)、[components/](../packages/webview/src/components)、[state/](../packages/webview/src/state)、[session/](../packages/webview/src/session) | `App.tsx` 按 `data-view` 路由到 `SessionApp`（编辑器会话面板）、`HistoryApp`（左侧会话列表）与 `SettingsApp`（编辑器区设置面板，左竖导航切换 模型 / 能力 / 系统）；`ModelSourcesPanel` 只负责模型来源列表，`SystemSettingsPanel` 合并运行模式、联网搜索、本地语音与局域网 HTTPS 证书，`CapabilitiesApp` 作为「能力」页复用；`state/` 为纯状态层（回放投影 `replay.ts` 与 `reducer.ts`，可离线单测）；`session/` 封装会话页输入区控制器与扩展消息通道；`components/` 为展示组件 |

已实现范围：

1. **统一配置与迁移**：启动加载时把旧 `settings.json`、`credentials.json`、`siwc.json`、`mcp.json`、`browser.json`、`skills.json` 与 `globalState` / `secrets` 合并为单个 `settings.json`（v4）并清理旧条目；旧 `speech-models/` 迁移到 `resources/speech-models/`；清理旧 `disableCopilotChat` 并恢复 `chat.disableAIFeatures`。
2. **会话落盘与恢复**：按事件边界追加 `step` / `turn_end`，图片写入 `.assets/`，重启扩展宿主或刷新页面后恢复界面与模型上下文；多个会话标签各自独立运行。
3. **会话标签与左侧历史**：会话以普通编辑器标签打开（标题跟随会话标题，刷新后由 Serializer 恢复），左侧 Runfold 面板只展示会话历史列表；标题栏齿轮在编辑器区直接打开设置面板（模型 / 能力 / 系统）；支持新建、打开、重命名、删除与状态同步。

## 非目标与后续演进

- 保留策略（按数量或天数清理）、导出 Markdown / JSONL、手动备份。
- 全文搜索、大量会话时改用 SQLite 索引（JSONL 日志格式保持不变）。
- 凭据加密或接回系统钥匙串；多设备同步。
- 项目级共享配置文件（如仓库内 `.agent/settings.json`）与用户级设置的覆盖规则。
- 跨工作区统一会话视图。
- 上下文压缩、超长工具结果外溢与子 Agent 会话的独立持久化。
