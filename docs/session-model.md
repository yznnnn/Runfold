# 会话模型（Session / Turn / Step）

本文约定 Runfold 的运行时与 UI 共用的会话模型，所有后续能力（工具执行、事件日志、上下文压缩、子 Agent 等）都以此为准。

## 层级总览

```text
Session（会话）
├─ 配置与状态：系统提示词、可用工具集合、messages 历史、当前活跃 turn
└─ Turn（回合）：从认领一次用户输入开始，到本轮不再有任何待执行工作结束
   ├─ UserMessage（用户输入，turn 的起点，不是 step）
   ├─ Step 1：一次模型请求 + 它触发的工具执行
   │  ├─ Reasoning（思考块，reasoning_content）
   │  ├─ Content（正文块，0 或 1 段）
   │  ├─ ToolCalls（工具调用块，0 或多个）
   │  └─ ToolResults（Observation，写回 messages 供下一个 step 使用）
   ├─ Step 2：下一次模型请求 + 工具执行
   └─ Step N：无 tool_calls，其 Content 即最终输出 → turn 结束
```

### 核心规则

1. **Session 是唯一的对话容器**：持有系统提示词、工具表、消息历史和运行状态；系统提示词作为独立字段保存（不在历史数组中），请求投影时置于消息最前；重置会话会清空 turn 历史并保留当前系统提示词。
2. **Turn 由一次用户提交开启**：当前实现禁止运行中提交新消息（`busy` 时输入框不可发送），因此一个 turn 与一条用户消息一一对应。
3. **Step 是一次模型请求周期**：一次 `model.complete()` 调用的全部产物加上它产生的工具调用与执行结果。
4. **思考、正文、工具调用不是 step 类型，而是同一个 step 内的内容块**：同一次模型响应可以同时包含 reasoning 与 content，也可以同时包含 content 与 toolCalls。
5. **工具结果不是 step**：工具执行完成后，结果以 `role: "tool"` 消息写回上下文，驱动下一个 step。
6. **最终输出是最后一个无 tool_calls 的 step 的正文**：带有 tool_calls 的 step 即使包含正文（例如“我先读取文件”），也不代表 turn 结束。
7. **推理内容需回传**：DeepSeek 等模型在带 `tools` 请求时要求历史中的 assistant 消息原样携带 `reasoning_content`，因此 `reasoning` 属于 step 的正文产物，同时写入 `ChatMessage.reasoning`。

## Turn 的终点

正常结束与异常终止条件：

| 终点 | 触发条件 | 事件 | 说明 |
|---|---|---|---|
| 正常完成 | 某个 step 的模型响应没有 `tool_calls` | `done`（`finishReason: "completed"`） | 该 step 的 content 即最终回复 |
| 用户中止 | 停止按钮 / `abort` / 会话重置 | `aborted` | 若没有任何正文与工具调用，补一条「（已停止）」 |
| 重复调用保护 | 连续 3 次相同工具调用且返回相同结果 | `error` | 疑似死循环安全网，停止本轮并在助手消息内提示 |
| 运行错误 | 模型请求失败或循环抛出未处理错误 | `error` | 错误展示在助手消息内，turn 结束 |

以下情况**不会**结束 turn：

- 审批被拒绝：返回一条 `ok: false` 的工具结果，模型进入下一个 step 继续处理；
- 等待用户回答（`ask_user`）：工具挂起等待用户选择，用户提交或跳过后作为工具结果写回上下文并继续当前 turn；
- 工具执行失败或超时：结果作为 observation 写回，模型可重试或总结；
- 某段正文流式结束但该 step 带 `tool_calls`：继续执行工具并进入下一个 step；
- 单个 HTTP 流结束：只代表当前 step 的模型请求结束。

## Step 的生命周期

```text
assistant_start(step)           # 开启一个 step（同一 turn 内可多次）
  ├─ reasoning_delta*           # 可选：思考内容流式增量
  ├─ text_delta*                # 可选：正文流式增量
  ├─ tool_start                 # 可选：工具开始执行（需要审批的工具先经审批）
  └─ tool_result*               # 每个工具调用对应一次结果（含被拒绝的情况）
→ 若存在 tool_results，则进入下一个 step；否则 done 结束 turn
```

一个 step 可能只有思考 + 正文（最终答案），也可能只有思考 + 工具调用，或思考 + 正文 + 工具调用。

`ask_user` 是阻塞型工具调用：`tool_start` 发出后工具挂起等待用户在界面上的选择（一次 1-4 题，支持单选/多选/自定义回答），`answer_question` 或「跳过」产生 `tool_result` 后模型进入下一个 step。结果三态为 `answered` / `declined` / `cancelled`：跳过（`declined`）返回 `ok: true` 并在结果里提示模型按最佳判断继续；用户点击停止或关闭会话标签时，挂起的提问以 `cancelled` 解挂并按 `aborted` 结束 turn。`ask_user` 的参数（问题与选项）和结果（选择/自定义回答）作为普通 `tool_call` 记录落盘（v2 格式无需变更），回放时渲染为只读问答卡片：保留完整问题、全部选项与「其他」自定义输入，标记已选项（跳过/取消时均未选中并附对应说明）。

### 上下文管理与输入治理

- **请求投影与预算**：上下文管理独立为 `packages/agent-core/src/context/`，内核循环每步调用 `ContextManager.buildRequest(messages, tools)`，从完整会话历史纯函数投影出请求快照；历史本身只增不改，UI 与持久化始终保留完整内容。预算 `inputBudgetTokens = contextWindow - 输出预留 - 安全余量`：输出预留默认 8192 且不超过窗口的 25%，安全余量默认取窗口的 5%（至少 512）；估算同时计入文本（中文 1 token/字、其余含空白 4 字符/token）、图片（按尺寸分块估算）、工具调用参数与工具定义 schema，并用模型返回的真实 `usage.promptTokens` 校准估算比例（限制在 0.5–2 倍，小样本忽略）。
- **分层治理**：仅在超预算时按需逐级介入，避免无谓裁剪：① 单条超长工具结果保留首尾、中间截断并标注省略信息（单条上限默认 8000 tokens）；② 从最旧开始把较早回合中超出最近 4 条的工具结果替换为省略占位（保留 `toolCallId`/`toolName` 与开头预览，当前最新回合的观察结果暂不动）；③ 按完整回合省略最早历史，并在系统提示词后插入「上下文已省略」说明，最近一个回合始终保留；④ 只剩最新回合仍超预算时继续清理其工具结果（至少保留最新一条）；⑤ 最后把最新一条工具结果截断到剩余预算内。工具图片合成消息带 `synthetic: "tool_image"` 标记，不会被误判为回合起点，整回合丢弃也不会拆散 `assistant.tool_calls` 与 `tool` 的配对。
- **配置与观测**：`AgentConfig.contextWindow` 默认 128000，可在模型设置中调整；触发裁剪或仍超预算时通过宿主 `log` 输出 `[context]` 摘要（估算/预算、消息数、丢弃回合数、清理工具数、省略图片数、校准系数）。
- **入站归一化**：用户附件在 Webview 用 canvas 压缩（长边 ≤1568px、二进制 ≤1MB、纠正 EXIF 方向、透明区域垫白、单边超过 8000px 直接拒绝），扩展端按文件头字节校验真实格式（PNG/JPEG/WebP/GIF）并重写规范 data URL；已满足限制的原图直接透传。压缩结果按内容哈希缓存，避免重复编码。
- **模型视觉能力**：`AgentConfig.supportsVision` 可配置；关闭时模型请求中全部图片被移除，并在对应消息末尾追加文本占位（含省略张数与文件名/尺寸摘要），界面仍保留原图展示。工具返回图片在无视觉能力时同样省略。
- **历史图片上限**：支持视觉时，每次请求只回传最近 `DEFAULT_MAX_CONTEXT_IMAGES = 4` 张原图（从最新消息向前计数），更早的图片以文本占位替换（如 `[图片已省略：...；仅保留最近 4 张原图]`）。上限裁剪只作用于发给模型的请求快照，不修改会话内消息，配置变化后可恢复。
- **工具图片**：`read_file` 读取图片文件时，工具结果附带归一化后的 `ImageAttachment[]`（`tool_result.images`）；由于 OpenAI 兼容协议中 `tool` 消息只能带文本，所有 `tool` 消息之后追加一条 `role: "user"` 的合成消息承载图片与说明（`buildToolImageMessageContent`）。工具读取图片经扩展宿主 RPC 复用 Webview 的 canvas 压缩管线，并带 LRU 缓存。
- **token 估算**：按 Anthropic 视觉分块口径 `ceil(width/28) × ceil(height/28)` 估算单图 token，用于附件缩略图徽标与图片悬停提示。
- **图片编号**：输入区附件缩略图与用户消息图片使用同一套 1..N 序号（移除图片后自动重新编号）；发送给模型时每张图片前插入 `[图片 N]` 文本标记并与界面顺序一致，系统提示词告知模型据此理解用户的 `#1`、`第 2 张` 等引用；带图片的 user 消息内容按「图片标记+图片 → 文本」顺序组装。
- **上下文引用**：在资源管理器右键文件、编辑器标签右键文件、编辑器选区右键或按 `Ctrl+Alt+L` / `Cmd+Alt+L`，可通过 `runfold.addFileContext` / `runfold.addSelectionContext` 命令把 `{kind:"file", path}` 或 `{kind:"selection", path, startLine, endLine}`（工作区相对路径、1-based 行号）推送到当前活跃会话（无打开会话时自动新建）。Webview 输入区为 contenteditable 富文本流，上下文以内联 chip 插入提示词文本中（如 `解释一下 [demo.js 4-7]`），与普通文本混排（退格可整块删除）；发送时 chip 序列化为内联标记 `@demo.js` / `@demo.js:4-7` 写入消息 content，同时随 `send_prompt.contexts` 传回结构化列表。会话日志的用户记录 content 保留内联标记并新增可选 `contexts` 字段（不改变 schemaVersion）；发给模型时通过 `buildUserPromptWithContext` 以「附加上下文（路径相对于工作区根目录）」文本块拼在用户正文前，回放时由 `splitContentWithContexts` 把内联标记还原为 chip（旧数据无标记时退化为消息开头展示），模型历史恢复时按同一规则重新拼装。消息中的上下文 chip 可点击（`open_context`），由扩展宿主按工作区相对路径打开对应文件标签页，选区上下文会同时选中对应行范围。助手正文里的行内代码路径（如 `` `index.html` ``、`` `demo.js:2-4` ``）与工作区相对路径 Markdown 链接也会被自动识别为可点击文件链接，不依赖提示词约定格式。正文和搜索来源中的 `http/https` 链接点击后通过内置 Simple Browser 在会话之外的编辑器分组打开标签页，Simple Browser 不可用时回退到外部浏览器。

## 当前实现映射

### Agent Core

| 概念 | 实现位置 | 说明 |
|---|---|---|
| Session | `Session`（[session/session.ts](../packages/agent-core/src/session/session.ts)） | 持有非 system 的权威历史 `messages`、独立字段 `systemPrompt`、工具表与上下文预算；`toolSnapshot()` 为每个 step 冻结工具快照，`beginTurn(input)` 创建 Turn 并驱动执行 |
| Turn | `Turn.run()`（[session/turn.ts](../packages/agent-core/src/session/turn.ts)） | 从写入 user 消息到发出 `done` / `aborted` / `error`；只负责循环、循环守卫与提交/丢弃决策，Step 成功才把消息原子写入历史，中止/异常/熔断时整步丢弃 |
| Step | `Step.run()`（[session/step.ts](../packages/agent-core/src/session/step.ts)） | 最小执行单元：完成一次「冻结请求投影 → 采样模型 → 执行本步工具」，返回 `completed` / `tool_calls` / `aborted` / `failed` 与可提交消息；`snapshot()` 产出内存快照供 `TurnRecorder` 落盘；步数只计数不设上限 |
| 思考块 | `ChatMessage.reasoning`、`ModelResponse.reasoning` | 来源为 DeepSeek 流式 `delta.reasoning_content`，通过 `onReasoningDelta` 上报 |
| 正文块 | `ChatMessage.content`、`ModelResponse.text` | 流式 `delta.content`，通过 `onTextDelta` 上报 |
| 工具调用块 | `ChatMessage.toolCalls` | 流式 `delta.tool_calls` 聚合为完整调用 |
| 工具结果 | `role: "tool"` 消息（[session/history.ts](../packages/agent-core/src/session/history.ts) 的 `buildStepMessages`） | 含 `toolCallId`、`toolName`、`content`，回传模型形成 observation；工具图片由同一纯函数另起一条合成 `user` 消息承载，实时执行与日志回放共用 |
| 上下文管理 | `ContextManager`（[context/manager.ts](../packages/agent-core/src/context/manager.ts)） | 每步由 `Turn` 经 `Session.buildRequest()` 调用，系统提示词在投影时注入消息最前，按预算与模型能力生成请求快照：图片治理、工具结果截断/清理、按回合省略历史、usage 校准；不修改会话历史 |
| 事件流 | `AgentEvent`（[shared/events.ts](../packages/agent-core/src/shared/events.ts)） | `assistant_start` / `reasoning_delta` / `text_delta` / `step_usage` / `tool_start` / `tool_result` / `done` / `aborted` / `error`；顺序由 `Turn.run()` 决定，工具事件由 `ToolExecutor` 发出 |

Agent Core 内部按三模块 + 薄共享契约组织，依赖方向为 `session → context`、`session → tool`，`context` 与 `tool` 互不依赖：

```text
packages/agent-core/src/
├── shared/        # 纯类型与窄端口：消息、配置、事件、权限类型与 PermissionGate、WorkspaceToolEnv / InteractionPort、URL 工具
├── context/       # 上下文工程：instructions（系统提示词骨架）、tokens、images、tool-results、manager（请求投影）、log
├── tool/          # 工具目录与执行管道：types、registry（ToolRegistry + ToolSnapshot）、pipeline（ToolExecutor）、capability
└── session/       # 会话与调度：session、turn、step、loop-guard（RepeatGuard）、input（用户输入与上下文引用）、history、log（落盘 schema）
```

`index.ts` 统一从根入口 re-export 全部公共符号，包外仍只通过 `@runfold/agent-core` 导入；`session/log.ts` 仅承载纯 schema，`Step` 只暴露内存快照，持久化记录由运行层 `TurnRecorder` 组装。

模型协议转换（协议层基于官方 SDK，重试、超时与 SSE 解析由 SDK 负责）：

- OpenAI 兼容（[openai.ts](../packages/llm/src/adapters/openai.ts)）：流式响应分别解析 `delta.reasoning_content`、`delta.content`、`delta.tool_calls`；历史中的 assistant 消息带有 `reasoning` 时，以 `reasoning_content` 字段回传给接口；非流式响应同样读取 `message.reasoning_content` 并通过 `onReasoningDelta` 上报。
- Anthropic（[anthropic.ts](../packages/llm/src/adapters/anthropic.ts)）：system 作为顶层字段，消息映射为 content block（含 `tool_use` / `tool_result` / `image`），流式 `thinking_delta` 与 `text_delta` 分别通过 `onReasoningDelta` / `onTextDelta` 上报；带 thinking 的 assistant 内容块在当前轮多步工具循环中按 tool_use id 缓存并原样回传以通过签名校验；用量将 `input_tokens` 与缓存读写 token 累加后对齐 OpenAI 的 `prompt_tokens` 口径。

### Webview

| 概念 | 实现位置 | 说明 |
|---|---|---|
| 一条 turn = 一条助手消息 | `UiAssistantMessage`（[state/types.ts](../packages/webview/src/state/types.ts)） | 不再按 step 拆成多条消息 |
| 多个 step | `UiAssistantMessage.steps: UiAssistantStep[]` | `assistant_start` 在当前 turn 内追加 step |
| step 内容块 | `UiAssistantStep { reasoning, content, toolCalls }` | 流式事件与工具事件都作用于当前 turn 的最后一个 step |
| 系统提示词 | `init` 消息携带 `systemPrompt` | 「会话详情」弹窗内展示可折叠「系统提示词」区块，默认展开，内容区限高滚动 |
| 耗时与用量统计 | `UiAssistantStep.startedAt/endedAt/usage/generationMs`、`UiToolCall.startedAt/endedAt` | 步骤条在步骤号后首先显示耗时，工具条显示耗时与失败摘要（exitCode/错误信息）；对话尾部元信息左侧三行展示用量摘要「总 / 输入 / 输出」，鼠标悬停「输入」显示 tooltip「缓存命中 · 未命中」，悬停「输出」显示 tooltip「思考 · 正文 · 工具调用参数」，右侧三行展示时间戳、耗时与模型名；正文与工具调用参数由剩余输出 token 按字符权重估算拆分（存在工具调用时带 `≈` 标记）；本会话累计（回合数、平均生成速度 = 输出 tokens / 模型生成耗时、总/输入/输出摘要及相同的悬停明细）单行居中显示在输入框外下方（不换行，超宽横向滚动） |
| 渲染 | [MessageView](../packages/webview/src/components/MessageView.tsx)（[AssistantMessageView](../packages/webview/src/components/AssistantMessageView.tsx) / [AssistantStepView](../packages/webview/src/components/AssistantStepView.tsx)） | 除最后一个 Step 外的中间步骤包在可折叠「执行过程」容器中（箭头 + 「执行过程 · S 个步骤 · 工具调用 N 次」，S 为中间步骤数，工具数为 0 时不显示工具统计，默认展开）；最后一个 Step 作为本轮最终输出渲染在执行过程之外，不参与其折叠；中间步骤各带可折叠收缩条「步骤 N · 工具调用 M 次」，各级收缩条左对齐；step 内按「思考 → 正文 → 工具执行」顺序渲染，思考与每个工具调用使用统一折叠块样式；仅最后一个 step 在流式期间显示光标与「思考中...」占位；单 Step 的 Turn 不显示执行过程容器；工具卡片可展示工具返回的图片；用户消息的图片与文本分离，图片位于文本气泡上方并带序号角标（纯图片消息不渲染空气泡）；用户图片与工具图片的悬停提示显示尺寸与估算 token，输入区附件缩略图底部显示 `≈token` 徽标；点击输入区附件缩略图、用户图片或工具图片均可弹出居中大图预览弹窗（点击遮罩、关闭按钮或按 Esc 关闭，导出 HTML 时移除按钮交互并保留图片与编号）；会话图片悬停时轻微上浮、显示主题色描边并出现「查看大图」提示遮罩，遵循 `prefers-reduced-motion` |
| 终点收尾 | `done` / `aborted` / `error` 分支 | 关闭 `streaming`、写入本轮 `meta`、清空 `activeAssistantId` 与待审批 |

持久化：Webview 不再读取 `vscode.setState` 中的消息缓存，而是由扩展宿主通过 `session_loaded` 下发会话日志事件重建界面，详见 [persistence.md](./persistence.md)。

## 与主流 Harness 的对照

| 框架 | 会话容器 | 外层单位 | 内层单位 | 备注 |
|---|---|---|---|---|
| Runfold（本项目） | Session | Turn | Step | Turn 聚合为一条助手消息，Step 含内容块 |
| DeepSeek Harness | Session（事件日志） | Turn | Step | 显式 `turn/start`、`step/start` 事件，turn 在无欠账时关闭 |
| Codex CLI（app-server） | Thread | Turn | Item | Item 包含 reasoning、commandExecution、fileChange、agentMessage 等 |
| Claude Agent SDK / OpenAI Agents SDK | Session | Run | 模型-工具迭代 | `maxTurns` / `max_turns` 限制的是内层迭代次数 |

## 后续演进（尚未实现）

已实现：append-only 会话事件日志与回放（Turn / Step 级持久化与历史会话恢复），见 [persistence.md](./persistence.md)。

- 运行中追加/排队用户输入：需要允许运行中提交消息，并把 turn 终点改为「无待执行工具且无排队输入」；
- 子 Agent：每个子 Agent 拥有独立 Session/Turn/Step，父 Agent 视委派为一次工具调用；
- 显式计划状态（todo_write / plan）、基于模型摘要的语义压缩（当前已实现确定性的图片/工具结果裁剪与按回合省略，后续可在触发压缩时调用模型生成跨回合摘要并持久化）；
- Step 级元信息（每步耗时、token 用量、结束原因）。
