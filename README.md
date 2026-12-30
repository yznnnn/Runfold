# Runfold

**See the work unfold.**

> **Complexity is inevitable. Obscurity is optional.**
>
> 复杂性不可避免，但晦涩并非必然。

Runfold 是一个面向 VS Code 和 code-server 的编程 Agent Harness。它把模型接入你的工作区，让 Agent 能读写代码、运行命令、操作浏览器，也让你看清它是怎样完成任务的。

**Runfold** 这个名字取自 **Run**（执行）和 **Unfold**（展开），两个词共用中间的 `un`。它表达了我想要的交互方式：**让 Agent 执行任务，让你按需展开过程。**

## 为什么做 Runfold

最初，我想亲手写一个 Harness，弄懂它的工作原理，也为下一份工作积累实战经验。从我在编辑器里按下回车，到 Agent 改完一段代码，中间到底发生了什么？模型收到了哪些指令？谁决定它能调用哪些工具？执行结果又怎样影响下一步？

这些问题也来自我每天的使用体验。我用过不少成熟的 Harness，还给 DeepSeek 的 Harness 写了一系列插件，把它调成自己用着顺手的样子。可随着功能越堆越多，工具变得越来越重，我却依然很难回答一个简单的问题：除了我写的那几句话，Harness 还往提示词里加了什么？

既然已经花了这么多精力让别人的工具适应我，为什么不从自己每天都在用的 VS Code 出发，从头做一个？

VS Code 有稳定的扩展接口，已经解决了文件管理、代码编辑和终端交互这些问题。我可以沿用熟悉的工作习惯，把精力放在模型、工具和人如何协作上。借助 code-server，我还可以把同一套工作环境部署到服务器上，从不同平台访问它。

## 我希望 Runfold 成为什么样的工具

假设我让 Agent 修复一个分页问题。它工作时，我只想瞥一眼就知道它在查代码、改文件，还是跑测试。等它说「修好了」，我可能只关心一件事：**它在浏览器里点过「下一页」，确认列表真的更新了吗？**

我希望点开那一步，就能看到它做了什么、看到了什么。再往前追，可以查到它读过哪些文件、给工具传了什么参数，甚至看到 Harness 给模型的系统提示词。写文件或执行命令之前，它会停下来，等我决定是否继续。

对我来说，透明不等于把整屏日志推给用户。**平时看得清进度，需要时查得到细节，关键时刻由人做决定。**

我想把 Runfold 做成一件能代表自己工程理念的作品。即使将来功能越来越多，我仍希望用它的人能看懂 Agent 的每一步，读源码的人也能顺着一个简单的循环，弄懂这一步是怎么发生的。

## 特性

Runfold 由标准 VS Code 扩展、React Webview 和自研的 TypeScript Agent Core 组成。

- **过程可见**：在会话详情里查看系统提示词，在对话里跟踪工具调用和执行结果，在浏览器标签页里观察 Agent 如何操作网页
- **极简 Agent Core**：单个 `model -> tool calls -> tool results -> 继续` 循环，零第三方运行时依赖
- **Pi 风格文件/命令工具**：`read_file`、`write_file`、`edit_file`、`run_command`，外加只读代码检索 `search_files`（文件名 glob + 内容正则）
- **联网搜索**：`web_search`、`web_fetch` 两个只读工具，基于 DeepSeek Search / Fetch API，回答附带来源链接
- **审批机制**：支持 `conservative`（人工询问）/ `ai`（AI 评审）/ `free`（非只读操作自动放行）三档权限，默认 `conservative` 下写文件与执行命令前弹出审批卡片
- **模型可选**：内置 Mock 模型可离线演示完整链路；采用"协议适配器 + 厂商预设"架构，支持 OpenAI 兼容接口、OpenRouter 兼容接口、OpenAI Responses（ChatGPT 订阅 SIWC）与 Anthropic Messages 协议，预置 DeepSeek、MiniMax、Anthropic、OpenRouter、ChatGPT 订阅（SIWC）等厂商预设
- **浏览器控制**：内置无头浏览器，Agent 可以打开网页、点击输入、读取页面结构，画面实时投射到独立的「浏览器」标签页
- **技能与 MCP**：内置 `windows-shell` 等技能，支持 `/技能名` 手动加载；可启停 MCP 服务器并配置自定义 stdio MCP
- **Webview 聊天 UI**：流式回复、工具卡片、审批卡片，以及编辑器区独立设置页（模型 / 能力 / 系统）
- **会话管理**：每个会话是独立编辑器标签页，支持并排/拆分、历史列表、重命名、删除、自动标题与 JSONL 持久化
- **多模式数据存储**：支持本地（local）、客户端（client）与中心服务端（server）三种模式，配置与会话可同步到中心服务
- **办公文档与图形渲染**：`.docx` / `.xlsx` / `.pptx` 自定义编辑器与 `office_*` 文档工具；支持 `runfoldviz-*` 代码块图形渲染
- **电脑桌面控制（可选）**：桌面画面投影与 `computer_*` 电脑操作工具，默认关闭，可在能力设置中开启
- **多模态与导出**：单条消息最多附 4 张图片；对话可导出为可离线打开的独立 HTML
- **语音输入**：输入框麦克风录音，经本地离线语音识别（sherpa-onnx WASM，模型按需下载）转写后插入光标处，全程不经过厂商接口
- **本地测试环境（可选）**：Windows 本机与 Linux Docker（Ubuntu 26.04）两个 code-server 环境，端口分别为 41880 / 41881，密码均为 `123`；定义与脚本收束在 `dev/`，运行数据已加入 `.gitignore`，不随仓库分发

## 整体架构

Agent 的模型调用、工具执行和会话循环都运行在 VS Code 扩展宿主（Node.js）进程中；Webview 只做界面展示与消息收发，不直接访问 `vscode` 或 runtime。

```mermaid
flowchart TB
  subgraph WEB["Webview（React，浏览器沙箱）"]
    WV["@runfold/webview<br/>会话 / 历史 / 设置 / 浏览器与 Office 视图"]
  end

  subgraph EXT["Extension Host（Node.js 进程）"]
    EXTAPP["vscode-extension（包名 runfold）<br/>组合根 + VS Code 适配：AgentHost / 面板 / 自定义编辑器"]
    RT["@runfold/runtime<br/>纯 Node Harness：SessionManager / PromptRunner / TurnRecorder / 工具与领域服务"]
    CORE["@runfold/core<br/>纯 TypeScript 循环：Session / Turn / Step、上下文治理、buildModelHistory"]
    LLM["@runfold/llm<br/>模型协议适配器、厂商预设、SIWC 与模型目录"]
    STORE["@runfold/storage<br/>JsonDocumentStore、原子文件读写、JSONL 与附件、HTTP 服务与远端同步"]
  end

  PROTO["@runfold/protocol<br/>跨边界纯数据类型契约"]
  EXTS["外部系统<br/>模型厂商 API / MCP Server / 中心存储服务"]

  WV <-->|"postMessage（UI 消息类型来自 protocol）"| EXTAPP
  EXTAPP -->|"只从 runtime 根入口装配"| RT
  RT --> CORE
  RT --> LLM
  RT --> STORE
  CORE -. import type .-> LLM
  PROTO -. "import type 复用内核数据类型" .-> CORE
  LLM --> EXTS
  STORE <-->|"client / server 模式 HTTP 同步"| EXTS
```

- **依赖收口**：`vscode-extension` 只依赖 `@runfold/runtime` 根入口、`@runfold/protocol` 类型和 `@runfold/webview` 根入口清单，禁止直接依赖 `core` / `llm` / `storage`。`runtime` 不依赖 `vscode`，通过 `AgentHost`、`PermissionGate` 等窄端口回调扩展壳。
- **内核纯净**：`core` 不依赖 Node API 和第三方运行时，只做模型-工具循环；模型调用接口类型以 `import type` 引自 `@runfold/llm/contract`，编译后擦除。
- **存储只管机制**：`storage` 负责原子写、JSON 文档读写队列、JSONL 解析、附件存取与远端字节搬运；厂商预设、SIWC 归一化和旧配置迁移在 runtime 配置层，模型历史重建在 core，写盘时机由 `TurnRecorder` 控制。
- **消息协作**：`webview` 与 `runtime` 互不 import，界面消息类型放在 `protocol` 并在 runtime 消息路由入口做运行时校验；图形渲染运行在断网沙箱 iframe 中。
- **运行模式边界**：`local` / `client` / `server` 决定数据与配置的存放和同步位置；三种模式下 Agent 循环都在当前扩展宿主中执行。架构边界由 `pnpm run test:architecture` 强制检查。

## 目录结构

```text
packages/              # pnpm workspace，各包依赖与公共导出见各自 package.json
  core/                # @runfold/core：纯 TypeScript Agent Core，零第三方运行时与 Node API、不依赖 vscode
    src/shared/        # 内核基础类型与窄端口（宿主、权限、交互、消息；模型契约类型 re-export 自 llm/contract）
    src/context/       # 上下文管理：token 估算、图片/工具结果治理、预算裁剪
    src/tool/          # ToolRegistry 端口、工具执行管线与纯文本编辑（text-edit）
    src/session/       # Session / Turn / Step 循环、日志记录类型、上下文格式化与 buildModelHistory 回放重建
  runtime/             # @runfold/runtime：纯 Node Harness Runtime，不依赖 vscode 或具体宿主面板
    src/session/runtime/ # 会话注册与生命周期、消息路由、审批/提问/媒体交互、端口定义
    src/session/run/   # PromptRunner 单轮编排、TurnRecorder、标题生成、技能命令
    src/tools/         # 能力组（core / web / browser / office / skills / mcp / computer）与统一能力解析
    src/browser/       # Playwright 浏览器会话、标签页/动作/ref 引擎（不含 VS Code 投影面板）
    src/mcp/           # MCP 连接、stdio 客户端、工具适配与内置 websearch server
    src/skills/        # 技能发现、解析、状态与工具封装
    src/permissions/   # 权限挡位策略与 AI 评审
    src/services/      # 模型来源/目录/额度、SIWC、能力与实例配置服务
    src/settings/      # 配置领域解释（厂商预设/凭据归一化/旧数据迁移）与 MCP 配置
    src/speech/        # 本地语音识别服务、worker 与模型资源管理
  llm/                 # @runfold/llm：模型接入适配器、厂商预设与工厂
    src/adapters/      # openai / responses / anthropic / mock 协议适配器
    src/auth/siwc/     # ChatGPT 订阅 OAuth、令牌刷新与凭据存储适配
    src/catalog/       # 厂商预设与模型能力元数据
    src/provider-api/  # 上游模型目录与额度接口
    src/contract.ts    # 自包含模型契约（子入口 @runfold/llm/contract，供 core 纯类型引用）
  protocol/            # @runfold/protocol：跨边界纯数据类型契约（仅 import type 引用 core）
  storage/             # @runfold/storage：纯 Node 文件/JSON 文档读写机制、会话日志/附件、实例模式、HTTP 服务与远端同步
    src/core/          # 原子文件写入、内容无关 JsonDocumentStore、文件与路径安全校验
    src/session/store/ # 会话 JSONL、回放、附件与索引持久化
    src/server/        # 中心服务端 HTTP 路由与 /admin 管理页
    src/remote/        # 客户端 API 与资源/会话同步
  vscode-extension/    # runfold：VS Code/code-server 适配层与组合根（不承载独立 Runtime 规则）
    src/extension.ts   # 扩展激活入口：注册视图、序列化器与命令
    src/extension-coordinator.ts # 组合根：装配 Runtime、存储与 VS Code 适配器
    src/host/          # AgentHost 的 VS Code 实现（文件、搜索、命令、图片）
    src/browser/       # bridge.ts / panel.ts：浏览器开关、投影面板与 VS Code 命令桥接
    src/office/        # Office 自定义编辑器、面板、管理器与 headless peer 入口
    src/panels/        # Webview HTML 渲染与标签页壳
    src/session/runtime/panel-host.ts # 会话 WebviewPanel 创建、挂载、恢复与标题同步（实现 SessionPanelPort）
    src/session/panel-adapter.ts # SessionPanelHandle → WebviewPanel 宿主侧转换
    src/webview-view-host.ts # 侧边栏 Webview 宿主：实现 SessionViewSink
  webview/             # @runfold/webview：React Webview UI（对话、历史、设置、能力管理、浏览器/Office 视图）
    src/MarkdownView.tsx # Markdown 渲染入口
    src/markdown/      # Markdown 渲染子模块
design/
  runfold-brand-kit/   # Runfold 品牌图标设计源稿（SVG / PNG / VS Code / GitHub / Web 多尺寸导出）
scripts/
  build.mjs            # esbuild 构建扩展与 Webview
  package.mjs          # vsce 打包 VSIX
dev/
  windows/
    code-server.mjs    # Windows 测试环境启动 / CLI 包装脚本
    https-proxy.mjs    # Windows 测试环境 HTTPS 反向代理
    install-extension.mjs
    runtime/           # gitignore：code-server 运行时
    data/              # gitignore：配置、用户数据、扩展与 TLS
  linux/
    Dockerfile         # Linux 测试环境镜像（Ubuntu 26.04 + code-server）
    entrypoint.sh      # 容器入口：自动安装扩展并启动 code-server
  scratch/             # gitignore：本地临时调试产物
```

## 快速开始

### 环境要求

- VS Code 1.150.0 及以上，或 code-server 4.151.0 及以上
- 浏览器控制功能需要系统已安装 Edge 或 Chrome
- 本地开发使用 Node.js 与 pnpm：Node 精确版本以根目录 `.nvmrc` 为准，pnpm 版本以根 `package.json` 的 `packageManager` 字段为准

nvm-windows 初始化环境（在仓库根目录执行）：

```powershell
$nodeVersion = (Get-Content .nvmrc).Trim()
nvm install $nodeVersion
nvm use $nodeVersion
$pnpmSpec = (Get-Content package.json | ConvertFrom-Json).packageManager
npm install -g $pnpmSpec
```

### 安装扩展

从 [Releases](https://github.com/yznnnn/Runfold/releases) 下载 `runfold-<version>.vsix` 后安装：

```powershell
# VS Code：命令面板执行 Extensions: Install from VSIX，或命令行
code --install-extension runfold-<version>.vsix

# code-server
code-server --install-extension runfold-<version>.vsix
```

也可以从源码自行构建打包：

```powershell
pnpm install
pnpm run build
pnpm run package   # 生成 release/runfold-<version>.vsix
```

### 本地测试环境（可选）

测试环境不指定工作区，默认打开空窗口；脚本与 Dockerfile 位于 `dev/`，运行时数据已加入 `.gitignore`，不随仓库分发。完整步骤见 [docs/dev-env.md](docs/dev-env.md)。

**Windows（本机，41880）**

1. 下载 code-server 4.151.0 的 `windows-amd64.tar.gz`，解压到 `dev/windows/runtime/`，确保存在：

   ```text
   dev/windows/runtime/code-server-4.151.0-windows-amd64/lib/node.exe
   dev/windows/runtime/code-server-4.151.0-windows-amd64/out/node/entry.js
   ```

2. 安装扩展并启动：

   ```powershell
   pnpm run install:ext   # 把 release/runfold-<version>.vsix 安装到本地 code-server
   node dev/windows/code-server.mjs
   ```

3. 打开 https://<本机IP>:41880/ （或 https://127.0.0.1:41880/），密码 `123`，在 Activity Bar 中点击 **Runfold** 图标打开 Agent 面板。

**Linux（Docker / Ubuntu 26.04，41881）**

```powershell
docker build -f dev/linux/Dockerfile -t runfold-ubuntu26 dev
docker run -d --name runfold-ubuntu26 -p 41881:8080 -v "${PWD}\release:/mnt/release:ro" runfold-ubuntu26
```

打开 http://<本机IP>:41881/ （或 http://127.0.0.1:41881/），密码 `123`。挂载 `release` 后容器启动时会自动安装最新 VSIX；重新执行 `pnpm run package` 后 `docker restart runfold-ubuntu26` 即可更新扩展。

### 使用 Agent

- **Mock 模式（默认）**：无需 API Key。发送任意消息会离线演示
  `read_file -> write_file -> edit_file -> run_command`，其中后三步需要点击“允许”审批。
- **真实模型**：点击左侧 Runfold 会话历史视图标题栏的齿轮图标（或执行 `runfold.openSettings` 命令）在编辑器区打开设置页，在「模型」分类选择厂商预设（`DeepSeek`、`DeepSeek（Anthropic 兼容）`、`MiniMax`、`MiniMax（Anthropic 兼容）`、`Anthropic（Claude）`、`OpenAI 兼容接口`、`OpenRouter 兼容接口`、`ChatGPT 订阅（SIWC）`）：
  - 预设已内置默认 Base URL、模型、上下文窗口与视觉能力（如 DeepSeek 默认 `deepseek-flash`、MiniMax 默认 `MiniMax-M4`），切换后自动带出，仍可手动修改
  - 自定义网关可选择 `OpenAI 兼容接口` 并填写 Base URL / 模型，任何提供 `/chat/completions` 的服务都可用
  - `ChatGPT 订阅（SIWC）` 无需 API Key：点击「Continue with ChatGPT」在系统浏览器完成 OAuth 授权后，使用 ChatGPT 订阅额度调用 Responses API；模型列表随账号动态拉取，凭据保存在 `globalStorageUri/settings.json` 的 `secrets.siwc` 域，token 自动刷新
  - API Key：与其他配置、技能、语音设置、会话历史一起保存在扩展数据目录（默认位于 `globalStorageUri` 下，随运行模式和数据目录配置变化），不写入源码；凭据为明文存储，注意保护该目录
  - 模型接入层的分层设计（协议适配器 + 厂商预设）见 [docs/llm-providers.md](./docs/llm-providers.md)
- **联网搜索**：设置中默认开启 `DeepSeek Search API`，使用独立的搜索 API Key（不回退复用模型 API Key）；未配置搜索 Key 时搜索工具自动禁用，并在设置页与工具清单说明原因
- 设置、凭据与会话历史持久化在扩展数据目录，刷新页面或重启扩展宿主后可继续历史对话
- 左侧 Runfold 面板只保留「会话历史」视图；标题栏提供 `+` 新建会话、地球打开浏览器与齿轮打开设置三个入口。设置以编辑器区单例标签页打开（重复触发会聚焦已有标签），左侧分类导航分「模型」「能力」「系统」三栏：「能力」下设「工具」（按核心、联网、浏览器、电脑桌面、Office 文档、技能、MCP 七组展示启用状态与原因）、「技能」、「MCP」三个子 Tab；「系统」分类管理运行模式（local / client / server）、联网搜索、本地语音输入与局域网 HTTPS 证书
- 点击历史会话会在中间编辑器区打开普通会话标签页，可并排/拆分多个会话，标签标题与会话标题同步
- 会话标题由当前配置的模型根据首条用户消息自动生成（Mock 模式或生成失败时回退为首条消息摘要），也可在历史列表中手动重命名
- 会话历史视图标题栏的 `+` 新建会话标签；历史项支持重命名、删除，删除会同步关闭对应标签
- 右侧栏归还给 GitHub Copilot Chat；旧版本写入的 `chat.disableAIFeatures` 禁用状态会在启动时自动恢复

## 工具集

内置核心与联网工具如下；此外 runtime 还会按能力装配浏览器（`browser_*`）、Office 文档（`office_*`）、技能加载（`load_skill`）、MCP 工具与默认关闭的电脑桌面（`computer_*`）工具。

| 工具 | 作用 | 参数 | 需要审批 |
| --- | --- | --- | --- |
| `read_file` | 读取文本文件或图片文件，支持分段读取 | `path`，可选 `startLine` / `endLine` | 否（只读自动放行） |
| `search_files` | 按文件名 glob 与内容正则检索代码，返回 `路径:行号: 内容`；只传 `glob` 时返回文件列表；跳过 `node_modules`、`.git` 与二进制文件 | `glob`、`pattern` 至少一个，可选 `path` / `caseSensitive` / `maxResults` | 否（只读自动放行） |
| `write_file` | 创建或覆盖文件（完整内容） | `path`、`content` | 受权限挡位控制（默认 `conservative` 需要） |
| `edit_file` | 精确文本替换，`oldText` 必须唯一匹配，兼容 CRLF | `path`、`oldText`、`newText` | 受权限挡位控制（默认 `conservative` 需要） |
| `run_command` | 在工作区根目录执行 shell 命令 | `command`，可选 `timeoutMs` | 受权限挡位控制（默认 `conservative` 需要） |
| `ask_user` | 向用户提出选择题以澄清需求或拍板决策，支持多选与自定义回答 | `questions`（1-4 题，每题 2-4 个选项） | 否 |
| `load_skill` | 按名称加载技能正文与参考文件 | `name`，可选 `file` | 否（只读自动放行） |
| `web_search` | 搜索互联网，返回标题、URL、摘要与发布时间 | `query`，可选 `count`（默认 5） | 否（只读自动放行） |
| `web_fetch` | 抓取网页并返回正文 | `url`（仅限用户消息或搜索结果中出现过的 http/https URL） | 否（只读自动放行） |

工具执行限制：

- 文件与搜索路径支持绝对路径；相对路径基于当前工作区根目录解析，不强制限制在工作区内（`search_files` 的检索范围与命令工作目录仍以指定路径或工作区根目录为准）
- `read_file` 单次最多返回 500 行；文件不超过 512KB 时可整文件读取，超过 512KB 时需显式指定 `startLine` / `endLine` 分段流式读取；除文本外还支持 PNG / JPEG / WebP / GIF 图片读取（图片输入需模型支持视觉）
- `run_command` 默认超时 60 秒，允许范围 1–300 秒；输出过长时保留首尾（约 65% / 35%），最终返回文本上限为 48K 字符（底层字节缓冲头尾各保留 192KB）
- `edit_file` 未匹配或多处匹配都会直接报错，不会修改文件
- `search_files` 内容检索单文件上限 1MB、最多扫描 20000 个文件，默认最多返回 100 条（上限 500 条），结果文本上限 20000 字符，超出时标记截断
- 网页正文截断至 12000 字符；网页内容被视为不可信外部数据，不能触发审批绕过或工具调用

## 开发命令

```powershell
pnpm run typecheck     # TypeScript 类型检查
pnpm run build         # 构建扩展与 Webview 到 packages/vscode-extension/dist
pnpm run watch         # 监听构建
pnpm run package       # 构建并打包 release/runfold-<version>.vsix
pnpm run install:ext   # 安装当前版本 VSIX 到本地 code-server
pnpm run version:patch # 提升扩展版本号（patch / minor / major），同步 CHANGELOG
pnpm run release:local # 本地发布前校验：check + test + package
```

修改扩展代码后，重新执行 `pnpm run package && pnpm run install:ext`，然后重启 code-server（或刷新窗口）加载新版本。

code-server CLI 也可以直接通过脚本调用：

```powershell
node dev/windows/code-server.mjs --version
node dev/windows/code-server.mjs --list-extensions --show-versions
node dev/windows/code-server.mjs --install-extension .\release\runfold-<version>.vsix --force
```

## 设计思路

这些原则既是实现时的取舍依据，也是判断一个改动该不该做的标准。

1. **过程可见**：系统提示词、每一步的工具调用与结果、浏览器画面都留在会话里，可以回看、可以追溯。界面默认只展示进度与结果，需要时再展开细节。
2. **Agent Core 与宿主解耦**：`packages/core` 不依赖 `vscode` 与 Node API，只通过 `WorkspaceToolEnv`、`PermissionGate`、`InteractionPort` 等窄端口访问执行环境、权限与交互。
3. **单循环**：`Turn` 循环推进原子 `Step`（模型请求、工具执行与结果回写在 Step 内完成，Step 定稿后才提交到会话历史），没有额外编排层。
4. **工具是契约**：工具不仅提供能力，也承载权限、审批、路径安全和给模型的错误反馈。
5. **小步演进**：一次只增加一个能运行、能验证的能力，并保持核心代码可读。
6. **单向依赖与共享契约**：跨边界纯数据类型放在 `@runfold/protocol`（仅 `import type` 复用 `core` 数据类型）；`vscode-extension` 只从 `@runfold/runtime` 根入口接入运行时，不直接依赖 `core` / `llm` / `storage`；`storage` 只做存储机制、不依赖 `llm`；`webview` 与 `runtime` 互不引用、经消息协作。公共接口统一从包根入口导入（`@runfold/runtime`、`@runfold/protocol` 等，`llm` 额外开放纯类型契约子入口 `@runfold/llm/contract`）。

## Windows 注意事项

code-server 4.151 的 Windows 版会把命令行传入的文件夹路径（`C:\...`）直接放进 `?folder=`，浏览器端 `URI.parse` 会把 `C:` 误判为 URI scheme，导致 Explorer 报 `Unable to resolve resource`。

[dev/windows/code-server.mjs](dev/windows/code-server.mjs) 不再传入工作区路径，并使用 `--ignore-last-opened` 让服务端忽略上次打开的目录，避免触发该问题；需要工作区时在 code-server 界面中手动打开目录即可。

更完整的测试环境启动步骤、HTTPS/证书说明和注意事项见 [docs/dev-env.md](docs/dev-env.md)。

## 后续方向

- 在现有 token 估算和上下文裁剪的基础上，探索长会话的摘要压缩
- 在写入前预览 diff，支持通过 checkpoint 回滚修改
- 细化审批策略，让用户自行设置命令白名单等规则
- 完善多工作区和多会话并发支持
- 扩展模型协议支持，例如 Gemini 原生协议
- 在现有 MCP 支持的基础上，让用户更方便地接入自定义工具
