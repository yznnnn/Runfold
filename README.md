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
- **审批机制**：写文件与执行命令前弹出审批卡片，由用户允许或拒绝
- **模型可选**：内置 Mock 模型可离线演示完整链路；采用"协议适配器 + 厂商预设"架构，支持 OpenAI 兼容接口、OpenAI Responses（ChatGPT 订阅 SIWC）与 Anthropic Messages 协议，预置 DeepSeek、MiniMax、Anthropic、ChatGPT 订阅（SIWC）等厂商预设
- **浏览器控制**：内置无头浏览器，Agent 可以打开网页、点击输入、读取页面结构，画面实时投射到独立的「浏览器」标签页
- **技能与 MCP**：内置 `windows-shell` 等技能，支持 `/技能名` 手动加载；可启停 MCP 服务器并配置自定义 stdio MCP
- **Webview 聊天 UI**：流式回复、工具卡片、审批卡片、设置抽屉（模型与能力管理）
- **会话管理**：每个会话是独立编辑器标签页，支持并排/拆分、历史列表、重命名、删除、自动标题与 JSONL 持久化
- **多模态与导出**：单条消息最多附 4 张图片；对话可导出为可离线打开的独立 HTML
- **语音输入**：输入框麦克风录音，经本地离线语音识别（sherpa-onnx WASM，模型按需下载）转写后插入光标处，全程不经过厂商接口
- **本地测试环境（可选）**：Windows 本机与 Linux Docker（Ubuntu 26.04）两个 code-server 环境，端口分别为 41880 / 41881，密码均为 `123`；定义与脚本收束在 `dev/`，运行数据已加入 `.gitignore`，不随仓库分发

## 目录结构

```text
packages/              # pnpm workspace，各包依赖与公共导出见各自 package.json
  agent-core/          # @runfold/agent-core：纯 TypeScript Agent Core，零第三方依赖、不依赖 vscode
    src/agent.ts       # AgentSession：内核循环（消息循环、工具调度、审批、取消）
    src/tool-registry.ts  # ToolRegistry 端口：内核只读列举与解析工具
    src/context/       # 上下文管理：token 估算、图片/工具结果治理、预算裁剪
    src/chat-context.ts # @文件/选区上下文引用的校验与序列化
    src/system-prompt.ts  # 系统提示词骨架与能力提示词片段拼装
    src/capability.ts  # 能力描述符：工具与提示词片段的绑定
    src/llm/           # ModelClient 端口契约：循环核心只依赖该接口，不感知厂商协议
  llm/                 # @runfold/llm：模型接入适配器、厂商预设与工厂，协议层基于官方 openai 与 @anthropic-ai/sdk
    src/index.ts       # createModelClient 工厂（预设 → 协议适配器）与导出
    src/adapters/      # 协议适配器：openai.ts（Chat Completions 兼容）、responses.ts（Responses API）、anthropic.ts（Messages）、mock.ts（离线演示）
    src/auth/siwc/     # ChatGPT 订阅（SIWC）OAuth：PKCE、loopback 回调、ID token 校验、令牌刷新与凭据存储适配
    src/catalog/       # 厂商预设与模型能力元数据（纯数据）：DeepSeek、MiniMax、Anthropic、OpenAI 兼容、ChatGPT 订阅（SIWC）等，详见 docs/llm-providers.md
    src/provider-api/  # 上游目录与额度接口：DeepSeek/MiniMax/SIWC 模型列表、MiniMax M Plan 额度
    src/shared/        # 跨协议公共能力：错误归一化与调试日志
  protocol/            # @runfold/protocol：扩展宿主与 Webview 的共享契约：ui.ts（会话/视图消息与快照）、browser.ts（浏览器面板协议）
  vscode-extension/    # runfold：VS Code 扩展 + 组合根（AgentHost 适配、面板宿主、能力装配）
    src/extension.ts   # 扩展激活入口：注册侧边栏视图、会话/浏览器面板序列化器与命令
    src/extension-coordinator.ts # 组合根：装配管理器与 store，负责初始化、能力装配与广播、配置保存、余额刷新
    src/browser/bridge.ts # 浏览器子系统门面：BrowserManager / BrowserPanelManager / 开关与投影命令路由
    src/browser/session.ts # 浏览器会话门面：生命周期、视口与帧推送、动作追踪；标签页/页面动作/ref 拆为 session-tabs.ts、session-actions.ts、session-refs.ts
    src/workspace-actions.ts # 编辑器动作：打开上下文文件、添加文件/选区上下文、打开外链与分栏解析
    src/export-html.ts     # 导出对话为可离线打开的独立 HTML
    src/host/          # AgentHost 的 VS Code 实现：index.ts 门面 + environment / files / search / command / images
    src/session/       # 会话管理模块：runtime/ 运行时与交互、run/ 单轮运行与记录、store/ 持久化与回放
      index.ts         # 模块对外门面（SessionManager / SessionStore / PromptRunner 等）
      runtime/session-manager.ts # 会话运行时注册表、打开/恢复/删除生命周期与会话列表广播（组装宿主、路由与交互）
      runtime/session-runtime.ts # SessionRuntime 结构与创建（能力装配、历史恢复、轮次计数）
      runtime/panel-host.ts      # 会话标签页宿主：WebviewPanel 创建、恢复挂载与标题同步
      runtime/message-router.ts  # Webview 消息分发：init / send_prompt / 审批 / 导出等
      runtime/interactions.ts    # 工具审批、用户提问、图片归一化请求与缓存
      run/prompt-runner.ts       # 单轮运行编排与生命周期管理
      run/turn-recorder.ts       # step / turn_end 落盘与 UI 事件转发
      run/title-generator.ts     # 新会话标题异步生成
      run/skill-command.ts       # 输入框 /技能名 手动加载解析
      store/session-store.ts     # 会话存储门面：写队列、JSONL 追加、loadSession 编排
      store/log-format.ts        # 日志格式门面：解析与归一化委托 log-parser，回放与模型历史委托 replay
      store/log-parser.ts        # JSONL 解析、记录归一化与兼容、标题与摘要
      store/replay.ts            # 回放事件（附件资产还原为 data URL）与模型历史重建
      store/attachments.ts       # 内容寻址附件落盘与读取
      store/session-index.ts     # index.json 加载/重建、排序与摘要更新
    src/webview-view-host.ts # 侧边栏 Webview 宿主：HTML 渲染、消息路由与广播
    src/tools/         # 能力组：core / web / browser / skills / mcp，各自包含工具、提示词与启用条件；registry.ts 提供 CapabilityToolkit 与装配器
  webview/             # @runfold/webview：React Webview UI（对话、历史、设置、能力管理、浏览器投影）
    src/MarkdownView.tsx # Markdown 渲染入口：插件装配与 a/table/div 组件映射
    src/markdown/        # Markdown 渲染子模块：hast 工具、文件引用链接插件、高亮语言配置、代码块后处理与 CodeBlock 组件
design/
  runfold-iris/        # Runfold 图标设计源稿（SVG / PNG / VS Code / Web 多尺寸导出）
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
- **真实模型**：点击左侧 Runfold 会话视图标题栏的齿轮图标打开「设置」抽屉，在「模型」页选择厂商预设（`DeepSeek`、`MiniMax`、`Anthropic（Claude）`、`OpenAI 兼容接口`、`ChatGPT 订阅（SIWC）`）：
  - 预设已内置默认 Base URL、模型、上下文窗口与视觉能力（如 DeepSeek 默认 `deepseek-flash`、MiniMax 默认 `MiniMax-M4`），切换后自动带出，仍可手动修改
  - 自定义网关可选择 `OpenAI 兼容接口` 并填写 Base URL / 模型，任何提供 `/chat/completions` 的服务都可用
  - `ChatGPT 订阅（SIWC）` 无需 API Key：点击「Continue with ChatGPT」在系统浏览器完成 OAuth 授权后，使用 ChatGPT 订阅额度调用 Responses API；模型列表随账号动态拉取，凭据保存在 `globalStorageUri/settings.json` 的 `secrets.siwc` 域，token 自动刷新
  - API Key：与其他配置、技能、语音设置、会话历史一起保存在扩展专属数据目录（`globalStorageUri` 下的单个 `settings.json` 与配套目录），不写入源码；凭据为明文存储，注意保护该目录
  - 模型接入层的分层设计（协议适配器 + 厂商预设）见 [docs/llm-providers.md](./docs/llm-providers.md)
- **联网搜索**：设置中默认开启 `DeepSeek Search API`，使用独立的搜索 API Key（不回退复用模型 API Key）；未配置搜索 Key 时搜索工具自动禁用，并在设置页与工具清单说明原因
- 设置、凭据与会话历史持久化在扩展数据目录，刷新页面或重启扩展宿主后可继续历史对话
- 左侧 Runfold 面板只保留「会话历史」视图；标题栏除 `+` 新建会话、地球打开浏览器外，齿轮图标打开全高设置抽屉，抽屉内分「模型」「能力」两个 Tab，其中「能力」再按「工具」（浏览器控制开关 + 全部工具清单：核心、联网、浏览器、技能、MCP，标注启用状态与原因）「技能」（Skills）「MCP」（服务器与自定义 JSON 配置）三个子 Tab 管理；支持 ESC 或点击遮罩关闭
- 点击历史会话会在中间编辑器区打开普通会话标签页，可并排/拆分多个会话，标签标题与会话标题同步
- 会话标题由当前配置的模型根据首条用户消息自动生成（Mock 模式或生成失败时回退为首条消息摘要），也可在历史列表中手动重命名
- 会话历史视图标题栏的 `+` 新建会话标签；历史项支持重命名、删除，删除会同步关闭对应标签
- 右侧栏归还给 GitHub Copilot Chat；旧版本写入的 `chat.disableAIFeatures` 禁用状态会在启动时自动恢复

## 工具集

| 工具 | 作用 | 参数 | 需要审批 |
| --- | --- | --- | --- |
| `read_file` | 读取工作区文本文件，支持分段读取 | `path`，可选 `startLine` / `endLine` | 否 |
| `search_files` | 按文件名 glob 与内容正则检索代码，返回 `路径:行号: 内容`；只传 `glob` 时返回文件列表；跳过 `node_modules`、`.git` 与二进制文件 | `glob`、`pattern` 至少一个，可选 `path` / `caseSensitive` / `maxResults` | 否 |
| `write_file` | 创建或覆盖文件（完整内容） | `path`、`content` | 是 |
| `edit_file` | 精确文本替换，`oldText` 必须唯一匹配 | `path`、`oldText`、`newText` | 是 |
| `run_command` | 在工作区根目录执行 shell 命令 | `command`，可选 `timeoutMs` | 是 |
| `web_search` | 搜索互联网，返回标题、URL、摘要与发布时间 | `query`，可选 `count`（默认 5） | 否 |
| `web_fetch` | 抓取网页并返回 Markdown 正文 | `url`（仅限对话中出现过的 URL） | 否 |

工具执行限制：

- 只允许工作区内的相对路径，越界路径会被拒绝
- 读取文件默认取前 500 行，单文件上限 512KB，拒绝二进制文件
- 命令默认超时 60 秒、最长 300 秒，输出截断至 128K 字符
- `edit_file` 未匹配或多处匹配都会直接报错，不会修改文件
- `search_files` 内容检索单文件上限 1MB、最多扫描 20000 个文件，默认最多返回 100 条（上限 500 条），超出时标记截断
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
2. **Agent Core 与宿主解耦**：`packages/agent-core` 不依赖 `vscode`，只通过 `AgentHost` 接口访问文件、命令与审批。
3. **单循环**：`AgentSession` 负责模型调用、工具调用、结果回写与终止条件，没有额外编排层。
4. **工具是契约**：工具不仅提供能力，也承载权限、审批、路径安全和给模型的错误反馈。
5. **小步演进**：一次只增加一个能运行、能验证的能力，并保持核心代码可读。
6. **单向依赖与共享契约**：依赖方向为 `agent-core ← protocol ← extension / webview`；UI 消息、能力快照与浏览器面板协议统一放在 `@runfold/protocol`，内核不承载界面协议，Webview 不直接引用扩展源码；跨包统一从包根导入（`@runfold/agent-core`、`@runfold/protocol`）。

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
