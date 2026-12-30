# Runfold 架构评审与演进建议

> 状态：评审记录与架构提案，目标部分尚未实施。评审基线：2026-12-26，当前 `packages/` 下的五个工作区包。本文区分现状、目标和迁移条件，不将规划中的模块视为已有实现。评分是结合当前项目定位的静态审查判断，不是测试结果。

**结论：保留现有五个包。下一步先在 `extension` 内分开 Agent 应用运行逻辑和 VS Code 集成逻辑，等边界稳定、确有复用收益时，再考虑提取第六个包 `agent-runtime`。**

项目当前以 code-server 中的本地编程助手为目标，同时希望内核透明、便于学习、每次只增加一个可验证的能力。判断分层是否成功，最直接的标准是：换一种模型协议、增加一项工具、重做聊天界面时，各自需要改动哪些模块？

文档分为两部分：第一部分评审现状（第一至四章），第二部分给出目标架构与演进建议（第五至九章）。

---

# 第一部分：现状评审

## 一、整体评价

以一个有潜力长期发展的 AI Coding Agent 工程为标准，对当前架构的综合评价约为 **8 / 10**，已明显超出普通学习型 POC 的水平。整体方向正确，不需要推倒重来，但已经到了适合做一次系统性架构治理的阶段。

| 评价维度 | 评分 | 说明 |
|---|---|---|
| 工程组织 | 9 / 10 | Monorepo 分包合理，包职责清晰 |
| 模块解耦 | 8 / 10 | 内核与宿主分离良好 |
| Agent 内核 | 8.5 / 10 | 简洁、透明、容易理解 |
| 模型接入架构 | 8.5 / 10 | 协议与厂商分离，扩展方向正确 |
| 工具扩展机制 | 8 / 10 | 已有良好的能力抽象 |
| 前后端通信 | 7 / 10 | 类型完善，运行时保障不足 |
| 会话管理 | 7 / 10 | 分层合理，存在状态一致性风险 |
| 持久化设计 | 8 / 10 | JSONL 事件日志适合当前阶段 |
| 安全设计 | 6 / 10 | 有基础防护，仍有需要专项治理的问题 |
| 可测试性 | 7.5 / 10 | 单元测试基础不错，缺少跨层验证 |
| 长期可维护性 | 7.5 / 10 | 部分模块开始承担过多职责 |

强项集中在“内核独立、循环简单、模型接入分层、能力机制可扩展”这几件事上；短板集中在“应用层与宿主耦合、状态一致性、安全边界和装配代码膨胀”。

## 二、当前架构总览

### 1. 逻辑分层

```text
┌──────────────────────────────────────────────┐
│                  Webview                     │
│  React UI：对话 / 历史 / 设置 / 浏览器投影      │
│  Reducer / 会话视图状态 / Markdown 渲染        │
└──────────────────────┬───────────────────────┘
                       │ postMessage
┌──────────────────────▼───────────────────────┐
│                  Protocol                    │
│          消息协议 / 数据契约 / 状态快照          │
└──────────────────────┬───────────────────────┘
                       │
┌──────────────────────▼───────────────────────┐
│                  Extension                   │
│  ExtensionCoordinator（组合根）               │
│  ├── SessionManager / PromptRunner           │
│  ├── TurnRecorder / SessionStore             │
│  ├── ConfigStore / SkillManager / McpManager │
│  ├── BrowserBridge / WorkspaceActions         │
│  └── VsCodeAgentHost / 能力装配               │
└──────────────┬─────────────────┬─────────────┘
               │                 │
┌──────────────▼─────────┐ ┌─────▼──────────────┐
│       Agent Core       │ │        LLM         │
│ Session / Turn         │ │ OpenAI Adapter     │
│ ContextManager         │ │ Anthropic Adapter  │
│ ToolRegistry           │ │ Responses Adapter  │
│ SystemPrompt           │ │ Mock Adapter       │
│ ModelClient 契约引用   │ │ Provider Catalog   │
│ AgentHost 端口         │ │ OAuth / 账号接入    │
└────────────────────────┘ └────────────────────┘
```

从设计手法上看，这是一种模块化单体（Modular Monolith）加端口与适配器（Ports and Adapters）的组合：Agent Core 通过接口与外部交互（模型调用遵循独立 SDK `@runfold/llm` 的契约），Extension 作为组合根装配依赖，会话状态由事件驱动。这些设计对 AI Agent 工程是合适的，而且没有为了“架构感”引入重型框架。

### 2. 五个包的实际依赖

下图中 `A → B` 表示 A 在源码或类型层面依赖 B，只列工作区内的直接依赖，不表示运行时消息方向。

```text
agent-core  → llm（仅 import type 引用 @runfold/llm/contract 纯契约）
llm         → 无其他工作区包（独立模型 SDK）
protocol    → agent-core
extension   → agent-core、llm、protocol
webview     → agent-core、protocol
```

| 包 | 当前职责 | 评审意见 |
|---|---|---|
| `agent-core` | `Session` / `Turn` 主循环、消息、上下文预算、工具与宿主端口、事件 | 保持独立和轻量；模型契约来自 `llm`，逐步移出具体产品配置、宿主操作和磁盘格式 |
| `llm` | 独立模型 SDK：模型契约、协议适配、厂商预设、鉴权、模型目录与额度接口 | 保留。不依赖 `agent-core`；相同协议优先增加预设，协议结构变化才新增适配器 |
| `protocol` | 扩展与 Webview 共享的消息、公开配置、能力快照、浏览器面板契约 | 保留。只描述跨边界交换的数据，不承担会话调度或权限决策 |
| `extension` | VS Code 集成、依赖装配、应用编排、工具与存储实现 | 保留。主要改进点是分开应用规则与 IDE 资源管理 |
| `webview` | React 对话、历史、设置、浏览器投影与视图状态 | 保留。允许复用内核公开的消息类型和纯函数，不直接引用扩展实现 |

### 3. 一次对话如何经过这些模块

```text
Webview 提交输入
  → Extension 接收消息，定位会话
  → PromptRunner 读取配置，装配模型、工具和宿主
  → Session.beginTurn() 驱动一个 Turn
      → ContextManager 生成本次模型请求
      → ModelClient.complete() 获取回复或工具调用
      → ToolRegistry 解析工具，经审批后执行，结果进入下一 Step
  → TurnRecorder 消费运行事件，组织日志记录并通知 Webview
  → SessionStore 保存记录；重新打开时分别重建模型历史和界面
```

## 三、值得保留的设计

### 1. Agent Core 独立于 VS Code

核心文件：`packages/agent-core/src/session/turn.ts`。

最有价值的架构决策是没有把 Agent 的核心逻辑直接写进 VS Code 扩展，而是让内核只依赖几个关键接口：

```text
AgentHost     # 访问外部工作区、审批与交互（由宿主实现）
ModelClient   # 调用模型（契约来自 llm/contract，由 llm 适配器实现）
ToolRegistry  # 列举与解析工具（由组合根装配）
```

当前审查没有发现 `agent-core` 直接导入 `vscode` 或 Node.js 内置模块，并且它有独立的 TypeScript 类型检查配置。这意味着同一个内核未来理论上可以服务于多种宿主：

```text
                 Agent Core
                     │
     ┌───────────────┼───────────────┐
 VS Code 插件      CLI 工具        Web 服务
 code-server      Terminal        独立客户端
```

**这是整个工程最有价值的架构决策之一，建议长期坚持。** 后续只需要注意别让具体宿主概念慢慢渗回内核。

### 2. Agent 主循环保持简单

`Turn.run()` 的核心逻辑可以概括为：

```text
用户输入 → 构建模型上下文 → 请求大模型
                                  │
                    是否存在工具调用？
                     ├── 否 → 完成
                     └── 是 → 审批 → 执行工具 → 写入工具结果 → 再次请求模型
```

目前 `session/turn.ts` 已支持流式输出、推理内容、工具调用、工具审批、图片输入、上下文治理、中止执行、用量统计和会话恢复。对这么多能力来说，复杂度控制得相当好。

不建议现在引入 LangChain、LangGraph 或其他大型 Agent 编排框架。**Agent 循环应该是整个系统中最容易理解、最不容易发生变化的部分。**

### 3. 模型协议与厂商预设分离

```text
packages/llm/src/
├── adapters/       # 按 API 形态实现：openai / responses / anthropic / mock
├── catalog/        # 厂商预设与模型能力元数据（纯数据）
├── provider-api/   # 上游模型目录与额度接口
├── auth/           # ChatGPT 订阅（SIWC）OAuth 等鉴权
└── shared/         # 跨协议公共能力
```

这里区分了两个容易混淆的概念：

| 概念 | 示例 |
|---|---|
| 模型厂商 | DeepSeek、MiniMax、Anthropic、OpenAI |
| 通信协议 | Chat Completions、Responses、Anthropic Messages |

新增一个 OpenAI 兼容厂商，大多数情况下只需要增加预设数据，而不需要改内核或复制请求代码。这是正确的扩展方向。

### 4. Capability 能力机制

相关代码：`packages/agent-core/src/tool/capability.ts`、`packages/agent-core/src/tool/registry.ts`、`packages/agent-runtime/src/tools/registry.ts`。

工具不再只是“一个函数”，而是和提示词片段、启用条件一起组织为能力：

```text
Capability
├── 工具定义与实现
├── 提示词片段
└── 启用条件（由装配逻辑决定）
```

当前已有 Core、Web、Browser、Skills、MCP 五类能力。未来新增 Git、数据库、终端管理、任务规划等能力都可以沿用这个模式，不需要修改 Agent 主循环。

### 5. JSONL 会话事件存储

会话采用追加式事件日志（会话头、用户消息、步骤、回合结束），配合会话索引和独立附件目录，而不是每次整体重写整个对话。

这个方案适合现阶段：容易调试和查看、追加写入成本低、支持历史回放与数据迁移、不需要额外数据库服务，而且已经考虑了日志版本兼容、附件去重、写入队列与索引重建。

**目前不建议为了“工程化”迁移到 SQLite。** 等出现全文检索、大规模历史、跨会话查询等真实需求时再考虑。

## 四、需要改进的地方

| 序号 | 问题 | 优先级 |
|---|---|---|
| 1 | ExtensionCoordinator 职责膨胀 | 高 |
| 2 | Agent Core 的职责边界不够纯粹 | 中高 |
| 3 | 工具能力存在多份事实来源 | 高 |
| 4 | 会话状态存在多个维护者 | 非常高 |
| 5 | 安全边界需要专项治理 | 最高 |
| 6 | 缺少独立的应用层 | 中 |

### 1. ExtensionCoordinator 职责膨胀（高）

文件：`packages/vscode-extension/src/extension-coordinator.ts`，审查时约 841 行，已经承担了：

- 模块初始化与依赖装配
- 配置管理与模型来源管理
- 模型列表刷新与额度刷新
- ChatGPT 登录 / 登出
- 能力管理与系统提示词构建
- Webview 消息广播
- 会话、浏览器、编辑器动作协调

问题不只是代码行数，而是**太多不同的变化理由汇聚在同一个类里**。未来每增加一种 OAuth 厂商、模型自动切换、Agent 模式、任务管理或权限策略，这个文件都容易继续膨胀。

建议让它回归真正的组合根，只负责创建对象和连接依赖，把有独立变化原因的逻辑拆成服务：

```text
extension/
├── extension.ts
├── extension-coordinator.ts        # 组合根
└── services/
    ├── model-source-service.ts     # 来源增删改查、激活
    ├── model-catalog-service.ts    # 模型列表获取与缓存
    ├── quota-service.ts            # 余额 / 额度刷新
    └── capability-service.ts       # 能力装配与启用状态
```

不需要引入依赖注入框架，继续采用当前的构造函数注入即可。

### 2. Agent Core 的职责边界不够纯粹（中高）

`agent-core` 虽然不依赖 VS Code，但仍承载了一些不完全属于内核的概念：

- `AgentHost` 接口直接列出 `readFile`、`writeFile`、`editFile`、`runCommand`、`searchFiles` 等具体操作。理想情况下内核只需要知道“可以请求执行一个已注册的工具”，具体工作区操作属于工具和适配器。
- `AgentConfig` 中的搜索厂商（`SearchProviderId`）、模型参数键（`ModelParamKey`），以及 `session-log.ts` 中的索引与磁盘格式类型，更接近应用配置层和持久化层，而不是推理内核。

理想的内核只关心：怎么调用模型、怎么管理上下文、怎么调度工具、怎么处理审批与取消、怎么产生事件；不关心搜索厂商、文件实现、存储格式、UI 和配置保存。

这个问题不需要一次性重构，可以在后续迭代中逐步收窄接口、移动类型。

### 3. 工具能力存在多份事实来源（高）

工具相关信息分布在这些位置，各自有存在意义：

```text
tools/registry.ts        # 实际装配哪些工具
tools/inventory.ts       # 设置界面展示哪些工具、是否可用
tools/*/specs.ts         # 工具定义
tools/*/prompt.ts        # 给模型的提示词描述
tools/*/index.ts         # 能力的启用条件
```

问题在于**启用状态和可用性的判断存在重复实现**：`tools/inventory.ts` 与 `tools/web/index.ts` 各自判断“MCP 搜索工具与内置搜索的关系”。

由此存在一种可能的不一致：开启 MCP 搜索、关闭内置联网搜索时，设置界面可能把 `web_fetch` 标记为启用，但实际执行时未必有可用的搜索/抓取 Provider。这是根据源码路径识别出的潜在偏差，不代表已复现。

建议引入统一的能力解析结果，让注册表、系统提示词和设置界面从同一份结果投影，遵循单一事实来源（Single Source of Truth）：

```typescript
interface ResolvedCapability {
  id: string;
  enabled: boolean;
  reason?: string;
  tools: readonly ToolDefinition[];
  prompt?: CapabilityPrompt;
}
```

详细落点见第六章。

### 4. 会话状态存在多个维护者（非常高）

一次对话同时存在多种状态表示，它们都有必要，但目前各自维护一部分生命周期：

```text
Session.messages
        │
        ├── TurnRecorder → JSONL 持久化记录
        ├── SessionRuntime → 运行状态（busy、abortController 等）
        └── Webview Reducer → UI 消息状态
```

审查中识别的具体风险：

**4.1 回复结束后立即发送，可能丢失消息。** `packages/agent-runtime/src/session/run/prompt-runner.ts` 在 `runtime.busy` 时直接 `return`；而 `Turn` 发出 `done` 事件后，前端可能已将忙碌状态解除，宿主却还在 `await recorder.flush()`。理论上会出现：前端允许发送 → 用户立即提交下一条 → 宿主仍在等持久化 → 消息被静默丢弃，而输入框已被清空。

**4.2 取消工具审批可能留下不完整的模型历史。** `packages/agent-core/src/session/turn.ts` 在发起审批前已经将带 `toolCalls` 的 assistant 消息写入内存；如果等待审批时取消，会直接以 `aborted` 返回，内存中可能缺少对应的 `tool` 结果。与此同时，`packages/storage/src/session/store/replay.ts` 在重建模型历史时会跳过中断步骤。于是**“中止后直接继续对话”与“关闭后重新打开再继续”可能送给模型不同的上下文**。

**4.3 中止 Agent 不代表中止正在执行的命令。** `AbortSignal` 已传递给模型、Web 工具和 MCP 等，但命令执行接口目前只传超时，`packages/vscode-extension/src/host/command.ts` 主要依靠超时终止进程，用户点击停止后某些命令可能仍在运行。

建议为一次对话建立明确的运行生命周期，由宿主维护权威状态，UI 依据宿主状态更新；引入 `sessionId` / `turnId` / `runId`，并为每次提交提供接受或拒绝的明确反馈。不一定需要状态机框架，使用 TypeScript 联合类型和显式状态转换函数即可。详细设计见第五章。

### 5. 安全边界需要专项治理（最高）

**5.1 模型 API Key 可能被跨厂商使用。** `packages/agent-runtime/src/tools/web/index.ts` 中，搜索 API Key 未独立配置时会回退到当前模型的 API Key；而内置搜索提供商 `packages/agent-runtime/src/tools/web/search.ts` 使用 DeepSeek 地址。这意味着当前激活的是其他厂商或自定义网关时，启用内置 DeepSeek 搜索后，该来源的模型凭据可能被发送至 DeepSeek 服务。这是根据源码确认的请求路径风险，不表示已经发生泄露。建议搜索凭据与模型凭据默认隔离，只有明确属于同一受信任服务时才允许复用，未配置时禁用工具并说明原因。

**5.2 凭据目前明文存储。** `settings.json` 的 `secrets` 域（API Key 与 SIWC OAuth 凭据）是便于本地实验的折中。长期看建议抽象 `CredentialStore` 接口（读取、写入、删除），底层按运行环境选择 SecretStorage 或受保护存储，业务模块不依赖具体存放位置。

**5.3 TypeScript 类型不能替代运行时校验。** Webview 发来的消息目前主要依靠静态类型约束。工具审批、文件操作、配置保存等关键消息应增加运行时校验；权限相关的输入应当默认拒绝无效值，而不是宽松转换。

### 6. 缺少独立的应用层（中）

当前一边是很清晰的 Agent Core，一边是很完整的 VS Code Extension，两者之间的业务编排分散在 `PromptRunner`、`TurnRecorder`、`SessionManager`、`TitleGenerator`、`CapabilityToolkit` 中，其中不少逻辑并不属于 VS Code。

如果未来要开发 CLI，`Session` 可以直接复用，但会话运行、历史保存、能力装配、标题生成、事件记录、中止与状态管理可能还要重新组织一遍，因为它们与 VS Code 宿主存在一定耦合。

长期方向是增加独立的 `agent-runtime` 包；但**先实现逻辑解耦，再实现物理分包**，不要现在就为了“可复用”而分包。详见第五、八章。

---

# 第二部分：目标架构与演进建议

## 五、目标架构：分清内核、应用运行层与宿主

现有架构最大的结构性缺口，是 Extension 同时承担了应用层（如何运行 Agent、管理会话、组织能力、恢复任务、实施权限策略）和宿主层（如何操作编辑器、访问工作区、创建面板、与界面通信）。早期这样做很合理，但随着工程发展会成为瓶颈。

### 1. 目标逻辑结构

下图表示建议的运行时协作关系。Runtime 首先是逻辑模块，可以和 Extension 在同一包、同一进程内工作。

```text
Webview（展示、输入、用户选择）
    ⇅ 由 protocol 描述的消息
Extension（VS Code 面板、命令、工作区、依赖装配）
    ⇅ 应用命令、运行事件与快照
Agent Runtime（会话、调度、能力选择、权限策略、记录与恢复）
    ├─ 驱动 Agent Core（模型与工具循环、上下文、事件）
    ├─ 通过模型端口使用 llm 提供的适配器
    ├─ 通过能力契约使用内置工具、MCP、Skills、Browser
    └─ 通过存储和交互接口访问宿主提供的实现
```

如果未来满足提取条件，包结构演变为六个核心包：

```text
packages/
├── agent-core
├── agent-runtime       # 规划中
├── llm
├── protocol
├── extension
└── webview
```

### 2. 各层职责

用一句话概括：

| 模块 | 职责 |
|---|---|
| `agent-core` | Agent 如何思考和行动 |
| `agent-runtime` | Agent 如何被组织和运行 |
| `llm` | 如何与不同大模型通信 |
| `protocol` | 各界面与宿主如何交换信息 |
| `extension` | 如何融入 VS Code 环境 |
| `webview` | 如何与用户交互 |

展开为责任矩阵：

| 关心的问题 | Agent Core | Agent Runtime | Extension / 具体适配器 |
|---|---|---|---|
| 一次请求如何推进？ | 模型调用、工具结果配对、步数上限 | 接收输入、启动和收尾一轮运行 | 将 IDE 操作转为应用命令 |
| 使用哪个模型？ | 按 `llm` 的 `ModelClient` 契约发起调用 | 选择本轮模型和有效预算 | `llm` 负责契约定义与厂商协议；宿主提供凭据和网络配置 |
| 能调用哪些工具？ | 从注册表查找并调用 | 根据配置、会话和策略解析可用能力 | 实现工作区、MCP、浏览器等操作 |
| 谁允许工具执行？ | 在执行前遵守审批结果 | 判断允许、拒绝或询问，关联本次请求 | 展示审批、传回选择，在资源访问处落实限制 |
| 如何停止？ | 响应取消信号，不再推进循环 | 管理取消范围、待决交互和最终状态 | 中止网络、进程、面板等实际资源操作 |
| 如何恢复？ | 接收合法的模型历史 | 决定记录、回放和中断处理语义 | 文件适配器负责 JSONL、索引和附件读写 |
| 谁管理界面？ | 不感知界面 | 提供运行事件与可查询快照 | Extension 持有面板；Webview 决定如何渲染 |

### 3. 为什么要区分 Core 与 Runtime

用一个类比：JavaScript 引擎不应该负责管理浏览器标签页，`agent-core` 也不应该负责管理用户会话、历史记录和任务调度。

- Core 像引擎：只负责一次推理循环和上下文，保持简单稳定。
- Runtime 像浏览器运行时：负责会话生命周期、能力装配、权限策略、历史、任务管理，以及未来可能出现的多 Agent 协调。
- Extension 像平台适配层：只负责把 Runtime 的能力接到 VS Code 上。

这样即使 Runtime 越来越复杂，Core 仍然可以保持容易理解。

### 4. 源码依赖规则

当前包依赖方向如下。运行层可以调用外部实现，并不意味着内层必须导入宿主的实现包。

```text
llm             → 无其他工作区包（独立模型 SDK，提供纯契约子入口 ./contract）
agent-core      → llm（仅 import type 引用 @runfold/llm/contract）
protocol        → agent-core（仅必要的公开数据类型）
storage         → agent-core、llm、protocol（纯 Node 存储、远端同步与共享 API DTO）
agent-runtime   → agent-core、llm、protocol、storage
webview         → protocol、agent-core
vscode-extension → agent-runtime、agent-core、llm、protocol、storage（组装依赖与 VS Code 适配）
```

- `agent-core` 不导入 `vscode`、React、具体厂商 SDK、文件存储实现或 UI 协议。它可以要求一次审批，但不需要知道审批卡片长什么样。
- `agent-core` 仅从 `@runfold/llm/contract` 纯契约子入口 `import type` 模型类型，不引用 `@runfold/llm` 根入口，避免把 Node 模块与厂商 SDK 类型拉入核心编译；`@runfold/llm` 不反向依赖 `agent-core`。
- `agent-runtime` 不导入 `vscode`、`vscode-extension`、`webview` 或 `WebviewPanel`。它通过 `SessionPanelPort`、`SessionViewSink`、`AgentHost` 工厂、能力端口与回调使用宿主能力，直接输出 `protocol` 的跨边界消息。
- `protocol` 描述跨进程、跨网络、跨宿主的边界消息与 API DTO，不做通用类型仓库，也不包含运行时类、方法回调、`Buffer` 或 Node HTTP 类型。同进程模块之间直接调用接口。
- `vscode-extension` 是宿主适配层与组合根：创建并连接具体实现，实现面板/编辑器/密钥/系统浏览器等 VS Code 能力并控制生命周期。跨包以 `package.json` 的 `exports` 为公共边界；`@runfold/agent-runtime` 只开放根入口 `"."`，禁止 `"./*"` 通配导出和包外深路径引用（由架构测试检查）。

### 5. 当前 Runtime 边界落地情况

独立包 `packages/agent-runtime/`（`@runfold/agent-runtime`）已建立，承接纯 Node 会话与能力运行逻辑，并由 `test/architecture.test.mjs` 自动约束其源码不得依赖 `vscode`、扩展宿主包或越出本包目录。

| 当前位置 | 职责 | 宿主侧适配位置 |
|---|---|---|
| `agent-runtime/src/session/runtime/session-manager.ts` | 会话注册、打开/删除/恢复、关闭视图清理、权限判定编排 | `vscode-extension` 的 `SessionPanelHost` 实现 `SessionPanelPort` 端口；`WebviewViewHost` 实现 `SessionViewSink` |
| `agent-runtime/src/session/run/prompt-runner.ts` | 一轮输入、配置快照、执行、落盘与收尾；通过 `createHost` 获取宿主执行环境 | `extension-coordinator.ts` 组合 `VsCodeAgentHost`、模型、审批与界面回调 |
| `agent-runtime/src/session/run/turn-recorder.ts` | 事件聚合为 Step / Turn 记录、写盘队列、终止事件延后释放 | 通过日志、事件与通知回调桥接到 Webview |
| `packages/storage/` | JSONL、附件、索引、配置与远端同步持久化 | 由 Runtime 与扩展共同通过接口调用 |
| `agent-runtime/src/tools/`、`mcp/`、`skills/`、`permissions/`、`browser/`（引擎部分） | 能力解析、工具实现与运行时资源管理 | Office 工具通过 `OfficeToolManager` 端口访问 VS Code OfficeManager；浏览器面板通过回调挂载 |
| `vscode-extension/src/extension-coordinator.ts` | 组合根：创建存储、宿主适配器、Runtime 服务并连接依赖 | 不承担具体模型来源/额度等业务规则，已拆至 `agent-runtime/src/services/` |

仍未完全内聚的部分：`AgentHost` 仍列出具体工作区文件/命令方法，`AgentConfig` 与 `session-log.ts` 仍含部分应用配置和日志类型，后续可按变化频率继续收窄；不需要为此重写已稳定的循环。

### 6. 判断模块分离是否合理的假想实验

| 假想变化 | 当前表现 | 理想表现 | 说明 |
|---|---|---|---|
| 不再使用 code-server，改用桌面版 VS Code | 较容易 | 较容易 | 采用标准 VS Code 扩展架构，没有改 code-server 内部源码 |
| 开发 CLI 版本 | 可复用 Runtime、Core、LLM 与 Storage，并替换 `SessionPanelPort` / `AgentHost` 适配 | 新宿主只需提供终端交互、命令执行环境与组合根 | 纯 Node 会话和工具链路已有离线集成测试支撑 |
| 接入全新模型协议 | 一般不需要改主循环 | 不需要改主循环 | LLM 分层设计成功 |
| 重做聊天界面 | 不需要改内核 | 不需要改内核 | 前后端分离方向正确 |
| 支持多 Agent 协作 | 容易在 extension 或 core 中堆逻辑 | 在 Runtime 中实现 | Core 保持单个循环，协调属于 Runtime |

这个项目最终希望成为的不是“带 AI 功能的 VS Code 插件”，而是**一个独立的 AI Coding Agent 系统，VS Code 是它的第一个宿主**。两者当前呈现给用户的产品形态相同，但架构发展方向差异很大：

```text
   VS Code       CLI       Web IDE      Desktop
      │           │           │            │
      └───────────┴─────┬─────┴────────────┘
                        │
                 Agent Runtime
                        │
          ┌─────────────┼─────────────┐
          │             │             │
      Agent Core       LLM       Capabilities
```

这并不意味着真的需要开发这么多客户端，而是架构不应阻碍未来作出这些选择。

## 六、能力扩展与状态归属

### 1. 能力扩展：统一解析，不急于拆包

`tools/`、`mcp/`、`skills/`、`browser/` 应具有独立职责，但现阶段可以继续位于 `extension`。它们的共同点是向 Agent 提供能力，区别在于资源和生命周期不同。

| 能力 | 提供者负责 | 不应进入内核的细节 |
|---|---|---|
| 内置工具 | 定义工具参数、执行与结果转换 | 工作区路径、Shell、操作系统差异 |
| MCP | 发现服务、连接、将远端工具映射为本地工具 | 子进程、通信协议、服务配置 |
| Skills | 发现技能、加载说明与资源、提供提示词 | 文件布局、启用状态存储、界面管理 |
| Browser | 提供页面动作、快照和按需截图 | 浏览器进程、标签页、画面投影与输入桥接 |

建议将**能否使用某项能力、原因是什么**集中到一次解析中。按工具记录启用状态、原因、审批要求和可执行定义，允许同一能力组内的工具状态不同。

```text
配置 + 本轮会话 + 服务可用性 + 凭据可用性 + 权限策略
                         ↓
                  统一的能力解析结果
             ┌───────────┼────────────┐
             ↓           ↓            ↓
         工具注册表    系统提示词    设置页公开清单
         可执行定义    可用项说明    含禁用项和原因
```

例如 MCP 搜索可以替代内置 `web_search`，却未必提供 `web_fetch`。后者要单独确认抓取服务可用，不能仅因存在搜索工具就显示为可用。设置页和运行时复用同一套判断规则，分别生成符合各自作用域的快照。

模块化不等于包越多越好，真正重要的是依赖关系而不是目录数量。未来如果某个能力模块足够成熟，或需要跨宿主复用、单独管理依赖、独立测试资源生命周期，再评估拆成独立包（如 `mcp`、`skills`、`browser`），不建议现在拆成九个包。

浏览器保留两条链路：模型通过工具获得结构化结果，用户通过面板观看画面。画面帧不应经过 Agent 循环。

### 2. 状态归属与关键约束

不要将所有状态合并为一个对象。应为每类事实明确一个维护者，其他模块从事件或快照得到自己需要的表示。

| 状态 | 建议的权威来源 | 其他模块如何使用 |
|---|---|---|
| 当前是否接受输入、是否等待审批、是否正在取消 | 宿主中的应用运行层 | Webview 订阅状态，不从最后一段文本自行推断 |
| 模型消息及工具调用配对 | `Session` | 上下文管理生成请求快照，不以 UI 展示文本恢复历史 |
| 已持久化的回合与步骤 | 会话日志 | 恢复模型历史与 UI；索引用于查询，不能替代日志 |
| 当前工具可用性及原因 | 能力解析结果 | 注册表、提示词与设置页分别投影 |
| 输入草稿、折叠、聚焦、滚动 | Webview | 不参与工具权限或任务终态判断 |
| 面板、进程、连接及订阅 | 对应宿主适配器 | Runtime 发出操作或取消请求，适配器负责实际释放 |

建议在现有 Session / Turn / Step 之上明确运行阶段，而不是增加第二套会话概念：

```text
空闲 → 准备 → 模型生成 → 等待审批或回答 → 执行工具 → 再次生成
                   └─ 无后续调用 → 收尾 → 空闲
任一运行阶段 → 取消或失败 → 收尾 → 空闲
```

无需审批的工具可直接执行。`done`、`aborted`、`error` 表示内核循环终止；运行层完成必要清理并确认可接收下一轮，是另一个时点。建议用 `sessionId`、`turnId`、`runId` 区分会话、持久化回合和运行实例；用提交标识关联输入与接受或拒绝回执。

后续迁移应保护以下行为：

1. 同一会话一次只有一个活跃回合。每次提交均有明确结果，忙碌时不得静默丢弃输入。不同会话的审批、取消和事件互不影响。
2. 同一配置与资源条件下，直接继续对话和重新打开后继续对话，已提交历史的语义应一致。中断步骤采用统一规则，不给模型留下未配对的工具调用。日志可保留中断信息供用户查看。
3. 权限策略由运行层决定，具体资源边界由适配器执行。UI 只传达用户选择；无效、过期或不匹配的审批不能授权。中止不代表已经发生的副作用会自动撤销。
4. 厂商凭据只交给获授权的目标服务。界面获取可用状态而非存储的凭据。日志、历史和公开快照不应承担密钥传输职责。

## 七、测试体系

目前已有多模块的单元测试基础：Agent Loop、Context Manager、System Prompt、LLM 适配器、MCP、Browser、Session Log、Webview Reducer、Config Store 等。

现在最大的风险已经不再是单个函数的行为，而是**多个模块组合之后的行为**。建议补充：

| 测试类型 | 需要验证的场景 |
|---|---|
| 会话集成测试 | 输入 → 模型 → 工具 → 结果 → 持久化 |
| 一致性测试 | 实时运行产生的上下文与重新加载后的上下文一致 |
| 中止测试 | 模型生成、工具审批、工具执行过程中取消 |
| 并发测试 | 两个会话同时运行，不相互污染 |
| 生命周期测试 | 运行中关闭、重新打开、删除会话 |
| 协议测试 | 无效 Webview 消息不会触发敏感操作 |
| 能力测试 | 工具清单、系统提示词、实际注册工具保持一致 |
| 凭据隔离测试 | 不同模型来源的凭据不会跨厂商使用 |
| 架构约束测试 | 禁止内核依赖 VS Code、Webview 依赖 Extension |

其中一个建议被定义为工程的核心不变量：

```text
实时模型上下文 ≈ 持久化后重新构建的模型上下文
```

需要覆盖正常完成、工具失败、中止、多模态等场景。

## 八、演进路线

| 阶段 | 建议动作 | 完成标准 |
|---|---|---|
| 1. 可靠性与安全治理 | 修复凭据隔离、提交与收尾竞态、取消后的上下文一致性、命令取消、关键消息校验、输出预算同步；补齐回归测试 | 能用离线模型、模拟工具和可控的存储延迟验证关键时序 |
| 2. 在现有包内分层 | 分离会话状态与面板绑定，解开 `PromptRunner`、`TurnRecorder` 对具体宿主的依赖；明确运行生命周期 | 不启动 VS Code 即可跑通提交、审批、工具执行、记录、中止和恢复 |
| 3. 收敛装配与状态 | 拆分 `ExtensionCoordinator`；统一能力解析；按需分离模型来源、模型目录、额度、能力服务；逐步缩小 `AgentHost` | 新增一项工具不需要同时维护多套启用规则，组合根不负责具体业务判断 |
| 4. 工程化与依赖约束 | 跨模块集成测试、架构依赖自动检查、统一格式与静态检查、日志与可观测性、架构决策记录（ADR），并同步现有文档 | 引入反向依赖或破坏跨层契约时，开发阶段即可发现 |
| 5. 提取 Runtime | 已创建 `packages/agent-runtime/` 并迁入会话、工具、能力、模型/实例服务及 16 个运行时测试 | 已通过：独立 `typecheck:runtime`、`test:architecture` 禁止依赖 VS Code，纯 Node 测试覆盖会话、执行、审批、中止和恢复；扩展构建与 VSIX 打包入口保持兼容 |

### 维护 Runtime 边界的约束

- `agent-runtime` 不导入 `vscode`、`@runfold/vscode-extension`、React 或 `WebviewPanel`；这些约束由架构测试在 `pnpm test` 中自动检查。
- 宿主通过 `SessionPanelPort`、`SessionViewSink`、`AgentHost` 工厂与回调注入界面、权限交互和工作区能力；跨端纯数据消息复用 `@runfold/protocol`。
- 新需求优先落在已有 Runtime 目录或宿主适配器中，不为每个模块再创建独立包；只有当某能力确实需要独立发布或独立进程复用时再拆包。

### 暂不建议做的事

| 不建议的方案 | 原因 |
|---|---|
| 引入 LangChain 等大型 Agent 框架 | 削弱自研内核的透明性 |
| 引入大型依赖注入框架 | 当前构造函数注入已经足够 |
| 拆分为微服务 | 增加部署和调试复杂度 |
| 引入消息队列 | 单机运行暂时没有必要 |
| 全面迁移 SQLite | 当前 JSONL 仍然适用 |
| 引入复杂状态机框架 | 先用原生 TypeScript 表达状态 |
| 大规模重写 React UI | 优先解决协议和状态一致性 |
| 立即实现多 Agent | 当前单 Agent 生命周期还应先完善 |
| 为每个类创建接口 | 只在真正的依赖边界建立抽象 |
| 同时拆分所有能力包 | 按需拆分，每次只改一个边界并保留回归验证 |

上下文摘要、并行工具、Plan / Ask 模式、Diff 审批、Checkpoint、长任务和子 Agent 是独立的产品需求，可作为后续能力方向，但不作为本次架构调整的前置条件。未来多 Agent 协调优先放在 Runtime，单个 Agent 的主循环仍归 Core。

## 九、最终判断与归属速查

从长期维护者角度看，项目目前处于：

```text
概念验证 → 功能原型 → 工程化原型 ← 当前 → 稳定可用的产品 → 可扩展的 Agent 平台
```

最重要的第一步已经完成：建立了一个不依赖第三方 Agent 框架、拥有自主核心循环、可以实际工作的 AI 编程助手。现在真正的问题不是功能不够多，而是随着功能增加，原本简单的架构能否继续保持简单。

后续应坚持三条原则：

1. **让 Agent Core 保持简单。**
2. **让每一种状态都拥有明确的权威来源。**
3. **让新增能力尽量通过扩展实现，而不是不断修改已有核心代码。**

如果从零重新设计这个工程，仍会采用与现在非常接近的顶层架构；最大的区别是从一开始就明确区分 Agent Core、Agent Runtime 和 IDE 宿主三层。不需要推翻任何现有顶层模块，也不一定立即新增 Runtime 包——可以先在 Extension 内明确其逻辑边界，再择机提取。

### 新需求应落在哪一层？

| 变化 | 首选修改位置 | 设计检查 |
|---|---|---|
| 新增兼容现有 API 的厂商 | `llm` 厂商预设与元数据 | 是否确实需要新协议适配器？ |
| 新增模型协议 | `llm` 适配器与契约测试 | 是否可以不改 Agent 主循环？ |
| 新增 Git 工具 | 能力提供者、工作区适配器与策略 | 注册、提示词和清单是否使用同一解析结果？ |
| 改版聊天界面 | `webview`，必要时扩展 `protocol` | 是否可以不改变模型消息与日志格式？ |
| 增加 VS Code 快捷键、标签页操作 | `extension` | 是否只调用已有应用命令？ |
| 新增 CLI 或无界面运行 | 新宿主适配器与组合根 | 会话、权限、取消和恢复是否可直接复用？ |
| 多会话调度、子任务和 Agent 协作 | 应用运行层 | 单个 `Session` 是否仍只负责自己的循环？ |

## 附录 A：静态审查发现与回归建议

以下是从源码路径识别的风险及验证建议，不代表已在测试环境复现，也不代表已经修复。按影响优先处理凭据隔离和会话可靠性，不必等待拆包。

| 关注点 | 当前路径与潜在影响 | 建议验证或修复 |
|---|---|---|
| 搜索凭据隔离 | `tools/web/index.ts` 在搜索 Key 为空时回退到当前模型 Key，`tools/web/search.ts` 使用 DeepSeek 地址。切换厂商或自定义网关后，可能把不相干的凭据发往搜索服务 | 默认隔离；只有明确授权且目标服务匹配时才复用。用模拟请求和虚构 Key 验证目标地址及请求头，不发送真实请求 |
| 提交与收尾竞态 | `session/run/turn-recorder.ts` 转发终止事件后，前端可解除忙碌；`session/run/prompt-runner.ts` 仍等待 `flush()`，忙碌分支直接返回 | 人为延迟存储，立即提交下一条；验证明确接受或拒绝、草稿可恢复、界面不挂起 |
| 取消后的模型历史 | `packages/agent-core/src/session/turn.ts` 在审批前写入工具调用；`session/store/replay.ts` 跳过中断步骤。直接继续和重新加载可能不一致 | 在等待审批及多工具中途取消，对比两条路径的下一次模型请求；验证调用与结果配对且不会重复执行已完成操作 |
| 命令取消 | `tools/core/tools.ts` 到 `host/command.ts` 的命令接口主要传递超时，未贯穿用户取消信号 | 将取消传到执行层；验证停止、超时、关闭面板时受管进程和等待中的交互均按约定收尾 |
| 消息校验 | `session/runtime/panel-host.ts` 与 `message-router.ts` 依赖静态消息类型，审批结果存在宽松布尔转换 | 从 `unknown` 校验关键消息的结构、类型和请求归属；测试错误类型、重复响应和过期请求，默认拒绝无效授权 |
| 能力一致性 | `tools/inventory.ts` 与 `tools/web/index.ts` 分别判断启用条件 | 覆盖搜索开关、MCP 替代、缺少凭据等组合，对比工具清单、提示词与实际可执行工具 |
| 输出预算 | 模型适配器可读取 `params.maxOutputTokens`，`session/runtime/session-runtime.ts` 创建内核和 `session/run/prompt-runner.ts` 切换配置时未同步该输出预留参数 | 明确有效输出参数和上下文预算的换算及上限；验证新建、切换来源、恢复会话三条路径 |
| 凭据存储 | 当前 API Key 与 SIWC 凭据明文存放在 `settings.json` 的 `secrets` 域，直接备份数据目录可能包含敏感信息 | 隔离凭据读写接口，评估目标宿主的 SecretStorage 或其他受保护存储；迁移前验证权限、失败恢复和备份排除规则 |

表中未以 `packages/` 开头的源码路径相对 `packages/vscode-extension/src/`。以上测试应补充现有内核、模型适配器、日志解析和 Webview reducer 单元测试，特别关注跨模块组合后的行为。本节所列行号和规模均为 2026-12-26 审查基线时的观测，后续重构后应复核。

## 附录 B：配套文档

- `docs/session-model.md`：Session / Turn / Step 定义、终止语义、上下文治理和 UI 表示。
- `docs/persistence.md`：凭据、配置、日志格式、索引和恢复流程。
- `docs/llm-providers.md`：协议适配器、厂商预设与新增来源流程。
- `docs/mcp-and-skills.md`：MCP、Skills 的发现、配置和能力接入。
- `docs/browser-control.md`：浏览器控制、画面投影和资源生命周期。
- `docs/dev-env.md`：Windows / Linux 本地测试环境与运行方式。
