# 电脑控制（Computer Use）设计方案

本文记录 Runfold 引入电脑控制（Computer Use）能力的讨论结论与设计方案：Agent 直接前台控制扩展宿主所在机器的当前桌面，用户直接观看 AI 操作；投影面板默认关闭、按需开启，用于远程 code-server 等用户看不到物理屏幕的场景，也支持在投影画面中进行人工接管。

相关文档：[架构说明](./architecture.md)、[浏览器控制设计方案](./browser-control.md)、[MCP 与 Skill 管理设计](./mcp-and-skills.md)。

**当前状态**：**Phase 1（后端工具链 + 会话授权 + 本地桌面直控）与 Phase 2（按需投影面板 + 人工接管/交还）均已实现，并通过自动化单测与真机冒烟测试**。驱动分发采用「VSIX 内嵌精简离线包 + 运行时解压到 globalStorage（在线下载回退）」；固定版本 `0.88.0` 已完成官方哈希核对、Authenticode 签名验证、内嵌 zip 零网络解压（约 1.6s）、计算器 `6 × 7 = 42`、桌面坐标 `capture_id` 点击不跳焦点，以及 Phase 2 双 MCP 连接隔离推流（投影不挤掉模型 `capture_id`）、接管输入中英文混合与 Backspace/Enter 下发、接管拒绝 AI 与交还强制重观察实测。剩余真机场景项见第十六、十七节。

## 本质概括

一句话本质：**用成熟开源的桌面执行引擎（Cua Driver）去动当前物理桌面，模型只通过精简包装后的工具与它交互；用户本地直接看屏幕，远程按需看同一块桌面的帧投影。**

核心边界只有两条：

1. **不重造底层执行引擎**：屏幕截图（WGC 等）、Windows UI Automation、系统键鼠输入、DPI 换算、元素 token、动作回执与取消，全部交给外部开源驱动进程（Cua Driver，MIT）。Runfold 只写纯 Node 的生命周期管理、MCP 工具适配、权限授权与预算保护。
2. **模型链路与用户投影链路分离**：模型通过精简后的 `computer_*` 工具获取语义结果与按需截图；投影面板只在用户主动打开时拉取「纯显示帧」（`display_only: true`，不改变模型坐标参考帧），经 `postMessage` 绘制到 Webview Canvas，不产生任何模型 token。

## 一、目标与非目标

### 1.1 目标

- **控制范围固定**：只控制 code-server 或 VS Code 扩展宿主所在机器的**当前交互式物理桌面**。不控制浏览器访问端所在的另一台电脑，也不跨机器寻找桌面。
- **前台直接接管键鼠**：允许 AI 把目标窗口切到前台、移动系统鼠标、操作系统键盘。用户可以直接看着 AI 在当前桌面上完成操作，不追求后台静默输入。
- **本地与远程统一体验，投影按需开启**：
  - 本地 VS Code 用户、本地浏览器访问本地 code-server 的用户，都能直接看到物理屏幕，默认直接看屏幕即可；
  - 远程浏览器访问 code-server 的用户看不到宿主机屏幕，可自行点开「电脑桌面」投影标签页查看实时画面；
  - 投影**默认关闭**，不自动弹出面板，未打开时后台零额外截图开销。
- **有人工接管能力**：打开投影面板后可一键「接管 / 暂停 AI」，把桌面控制权交给人；交还后 AI 重新观察当前屏幕再继续。
- **权限低摩擦**：AI 连续点击鼠标时不能每一步都弹审批窗。会话首次操作电脑时授权一次，会话内持续生效，用户可随时停止或撤销。
- **架构为后续 macOS 保留余地**：首期以 Windows 体验为主（Linux 产品策略上优先走命令行，不启用电脑控制），但领域层接口不绑定 Windows 专有概念（如 HWND），底层驱动同为 Cua Driver 的 macOS 版本使用同一套 MCP 协议。
- **保持工程既有约束**：
  - `agent-runtime` 纯 Node、零 `vscode` 依赖，且对外仅通过根入口导出公共接口；
  - `protocol` 仅承载纯数据契约（类型定义），不放运行时接口或回调函数；
  - 不改变现有消息协议、持久化格式和模型输入协议（模型侧仍走通用视觉 Function Tools + `images` 附件链路）。

### 1.2 非目标（首期不做）

- 不做独立虚拟机（Windows VM / Hyper-V / QEMU VM）、VM 母本快照 Fork、Docker Windows 桌面或 Linux Xvfb 虚拟桌面。
- 不使用 Windows 子会话 / 回环 RDP 第二桌面（如 Win-Pilot 的 Task Desktop），也不做后台隐藏桌面（`CreateDesktop`）。
- 不追求「人和 AI 在同一屏幕上同时进行前台键鼠操作互不干扰」——物理键盘焦点只有一个，前台直控模式下人接管时 AI 必须暂停。
- 不尝试绕过或自动点击 UAC 安全桌面、锁屏界面、密码管理器主界面（Windows 安全边界，设计上也不应该自动化）。
- 不做子代理隔离执行（Runfold 当前没有通用 `subagent` 工具）和 JS 代码沙箱编排（PTC / `Exec` 代码模式，Runfold 当前没有通用代码沙箱运行时）。
- 不接 Anthropic / OpenAI 厂商私有的原生 `computer` 特殊工具协议（避免修改 `agent-core` 工具模型与 `llm` 适配器结构，也不绑定单一模型供应商）。
- 不新增 Streamable HTTP MCP 客户端（现有 `StdioMcpClient` 足够支撑本地外部驱动子进程）。
- 不把 Cua Driver 之外的其他桌面 MCP 服务（Windows-MCP、desktop-touch-mcp 等）纳入首期正式依赖。
- 不开放大量细碎用户参数（DPI 模式、前台延迟、点击速度、颜色等一律不暴露配置项）。

## 二、关键决策总表

| 问题 | 决策 |
| --- | --- |
| 控制目标 | 扩展宿主所在机器的**当前物理交互式桌面**，前台直控，允许切前台与系统键鼠输入 |
| 底层驱动 | **Cua Driver**（`trycua/cua` 的 Cua Driver 原生二进制，MIT），外部子进程运行，不走 native addon 进扩展宿主 |
| 驱动启动形态 | `cua-driver.exe mcp --legacy-mcp`（细分工具 MCP，0.88.0 实测 37 个工具），Runfold 自己 spawn 与持有 stdio 连接；不用 `cua connect setup`、**绝不执行官方 `install.ps1`**（会改 PATH 并注册开机自启计划任务） |
| 驱动分发与安装 | **首发内嵌 `cua-driver-rs-0.88.0-windows-x86_64-cli.zip`（16.43MB）到 VSIX 作为离线包**，运行时解压到 `<globalStorage>/computer/cua-driver/releases/<version>-windows-x86_64/` 后启动（不在扩展安装目录直接跑 exe）；内嵌 zip 缺失时回退同一版本 URL 在线下载到 `<globalStorage>`，两条路径共用同一套校验与原子解压逻辑 |
| 驱动版本与哈希 | 固定 `0.88.0` 精简 `cli.zip`，SHA256 钉死在 `release.ts`（`f8b7e3d8...41ccd`，已与官方 `SHA256SUMS` 核对一致）；解压整目录保留 `cua-driver.exe`、`cua-driver-uia.exe`、`LICENSE`、`THIRD_PARTY_NOTICES.md` |
| 模型工具形态 | Runfold 内置 `computer` Capability，固定 `computer_*` 工具名；在 `tools/computer` 对 Cua 37 个细分工具做**白名单 13 个、统一 `target` 参数抽象、参数收窄与权限包装**，不透传全量工具 |
| 驱动复用方式 | 复用现有 `StdioMcpClient`（连接、超时取消、进程树回收）与 `formatMcpResult`（MCP 图片 → `ImageAttachment`），**不接入 `McpManager` 的用户自定义 MCP 全局列表** |
| 能力开关 | `settings.json` 新增 `computer` 域（`{ enabled: boolean }`），默认关闭；接入 `resolveCapabilities` 单一装配入口与设置页工具清单 |
| 权限模型 | 观察类工具 `risk: "read"` 自动放行；动作类工具采用**会话级电脑控制授权**：首次询问一次，授权后本会话动作按规则放行（`source: "rule"`），不污染 `run_command` 等其他工具的权限挡位 |
| 用户停止手段 | 未开投影时复用 Runfold 会话已有的「停止」按钮（`AbortSignal` 取消）；打开投影后额外提供「接管 / 交还」「停止电脑控制」按钮 |
| 防失控机制 | 会话级桌面控制互斥锁（同一时刻只允许一个 Runfold 会话驱动桌面）+ 单轮最大电脑动作预算与任务时长上限；已派发或状态不确定的动作**绝不盲目重放** |
| 投影面板 | 独立编辑器 Webview 标签页（仿照 `BrowserPanelManager` / `RuntimeTabHost`），独立 Webview bundle；画面走 `postMessage` JPEG 帧，Canvas 绘制 |
| 投影取帧 | `get_desktop_state` 携带 **`display_only: true`**（纯显示用，不注册动作截图、不改变模型坐标参考帧）+ `screenshot_format: "jpeg"` + 限长边与限帧 |
| 人工接管输入 | 复用改造 `useInputBridge`（支持中文输入法 `CompositionEvent` 与粘贴），经 `postMessage` 回传宿主，由宿主映射为桌面坐标后调用驱动输入接口 |
| 跨平台门控 | 首期装配层限定 `process.platform === "win32"`；领域层与投影协议使用平台无关的字段（坐标、尺寸、元素 token），为未来 macOS 留位 |

## 三、讨论中被否决的路线与原因

讨论过程中评估过多种桌面隔离和驱动方案，最终收敛到「当前桌面前台直控」，以下路线明确排除，避免后续重复论证：

| 被排除路线 | 否决原因 |
| --- | --- |
| **跨机器控制客户端电脑**（如 code-server 在远端盒子上，想控制浏览器所在笔记本的桌面） | 用户已明确范围限定为「控制 code-server 或 VS Code 本体所在的机器」。外部驱动子进程天然与扩展宿主同机，无需补 HTTP MCP、隧道或本地伴侣代理 |
| **完整 Windows VM + 母本快照**（QEMU+WHPX / Hyper-V / `dockur/windows`） | 隔离虽好，但用户明确「希望控制的不是另一个独立的虚拟电脑」：VM 是独立 OS，装好的软件、登录态和用户环境都在 VM 内而非当前环境，且首次镜像准备重（几十 GB、Windows 授权与激活问题、常驻 4–8GB 内存） |
| **Windows Sandbox + 微软 WinApp CLI** | 官方要求管理员开启 `Containers-DisposableClientVM` 并**重启系统**；全系统同时只能开一个且为共享环境；**真实键鼠输入与录屏要求物理桌面上的 Sandbox 客户端窗口保持连接且不能最小化**（冷连接/重连还会短暂抢焦点，关闭即销毁数据）——不满足「不打扰当前桌面」的预期 |
| **同机独立子会话 / 回环 RDP 第二桌面**（Win-Pilot Task Desktop） | 虽然能共享已装软件，但底层是回环 RDP 子会话：与 UU 远程 / ToDesk / AnyDesk 等远控软件存在冲突（外部远控可能把 AI 子会话投给用户看）；全系统子会话设施可能被占用、无独占 API；它的默认画面载体还是主桌面上的原生 Win32 浮窗而非 Webview，且按用户身份隔离会导致 per-user 安装装到子会话用户目录而非当前用户目录 |
| **Windows 任务视图虚拟桌面（Win+Ctrl+D）或 `CreateDesktop` 隐藏桌面** | 任务视图虚拟桌面共享同一套物理鼠标键盘焦点，切过去就会离开当前文档；`CreateDesktop` 非活动输入桌面无法接收系统级 `SendInput`，DWM 截图与 UIA 大量异常，跑安装向导类任务可靠性极低。Windows 没有 Linux `Xvfb` 那种「同一用户下两块独立显示与输入服务器」的原生等价物 |
| **后台 UIA / 窗口消息零前台输入为主路线** | 用户明确放宽约束为「可以直接拿走当前鼠标键盘控制权」。前台直控可使用系统原生输入，覆盖安装向导、自绘 UI、拖拽等后台投递无法覆盖的场景，成功率更高、逻辑更简单 |
| **进程内 native `.node` 模块直接装进扩展宿主** | 存在 Electron Node ABI 重编译、VC++ 运行库、崩溃拖垮扩展宿主、VSIX 体积与签名分发问题；外部独立进程隔离崩溃且生命周期清晰 |
| **直接运行官方 `install.ps1` 安装驱动，或把 exe 放扩展目录直接运行** | `install.ps1` 会修改用户 PATH，且代码中 `[switch]$AutoStart = $true`（尽管上方注释写 Default off）默认注册登录自启计划任务，脱离 Runfold 进程生命周期管控；把运行中的 exe 放在扩展安装目录会在扩展升级替换目录时触发 Windows 文件占用（EBUSY），故统一解压到 `<globalStorage>` |
| **复用 `McpManager` 把 Cua 当用户自定义 MCP 挂上** | 非内置 MCP 工具全部按 `risk: "ask"` 处理（包括只读截图），在 `conservative` 挡位每步弹窗；工具全局注入所有会话污染日常编码上下文；32+ 工具无法白名单收敛；配置变更会触发全局 `reconnectAll` |
| **Webview 直接连 `ws://127.0.0.1` 或 `<iframe src="http://127.0.0.1:...">` 做投影** | 在远程浏览器访问 code-server 时，Webview 内的 `127.0.0.1` 解析的是**用户客户端电脑**而不是 code-server 宿主机，导致连不上；还会引入 CSP `connect-src` / `frame-src` 放开和端口暴露问题。走现有 `postMessage` 帧桥可统一本地与远程 |
| **复制 `cua-spacesd` 内置 HTML5 Viewer 源码进 Runfold** | `cua-spacesd` 目录及其内置 Viewer 为 **FSL-1.1-MIT**（两年后转 MIT，限制直接竞品商用），不能混入 MIT 许可的 Runfold 仓库。首期纯前台直控也不需要 `cua-spacesd` |
| **自动点击 UAC / 强绕安全桌面 / 驱动内自动识别按钮文字执行高危确认** | UAC 安全桌面故意隔离普通进程输入；模型识别截图文字属于 best-effort，不能替代硬权限边界。首期明确停在安全边界由人处理 |

## 四、行业参考与 Cua Driver 选型依据

### 4.1 主流 Harness 的做法对我们的启示

调研 DeepSeek Harness（DSH）、OpenAI Codex、Claude Code / Desktop、TRAE 后确认：

- **底层引擎与上层模型接口分离**：DSH 默认用自研 macOS Swift / Windows .NET 10 helper，同时提供实验性 Cua Driver 适配器，通过单槽位注册器隔离底层驱动；TRAE 自持 `@byted-solo/computer-use-mcp` 工具外壳与 Skill，Windows 基线用自研 AHA（`aha_cua.dll`），并内嵌了基于 `libs/cua-driver/rust` 源码定制编译的 `cua-driver-private`（`0.34.0-trae.1`）作为切换变体。
- **结论**：Cua Driver 是**当前优秀的开源跨平台桌面执行底座之一**（标准化的是截图、UIA、后台/前台投递与动作回执原语），但各家都没有把它的原始参数格式直接当唯一模型接口——模型侧工具契约仍由 Harness 自己掌控。因此 Runfold 固定 `computer_*` 短前缀工具名，内部映射到 Cua 工具。
- **权限**：DSH、Claude、TRAE 都采用按应用/按会话授权，而非每次点击询问。Runfold 首期简化为「会话级电脑控制授权」。
- **上下文保护**：头部 Harness 普遍采用 UIA 树 + diff 优先、截图按需、批量动作或代码模式编排（PTC）。Runfold 首期不造 PTC 沙箱，先用「精简 UIA/截图工具 + `run_steps` 小批量动作 + 既有图片治理」达到类似省 token 效果。
- **安全细节**：屏幕文字属于不可信输入；超时/取消后绝不自动重放可能已送达的输入；接管/交还时清理按住的键。

### 4.2 为什么首期选 Cua Driver 而不是 Windows-MCP

- 跨平台一致性：Cua Driver 同时支持 Windows、macOS、Linux（首期只用 Windows，后续 Mac 可复用同协议），Windows-MCP 只支持 Windows 且当前要求 Python 3.14+；
- 零重型运行时依赖：Cua Driver 是独立原生二进制（不需要 Python 3.14 / `uv`），不需要 .NET 运行时（对比 Win-Pilot 的 WGC 需要 .NET 8 Runtime）；
- 自带适配当前模式的精细参数：`get_desktop_state` 的 `display_only`、`screenshot_format`、`max_image_dimension`、`coordinate_space` 与 `capture_id` 坐标换算，恰好同时服务模型观察与用户投影。

许可证边界：
- **Cua Driver** 本体与 **`@trycua/cua`** npm SDK 均为 MIT；
- **不使用** `cua-spacesd` 及其内置 Viewer（FSL-1.1-MIT），也不执行会修改 Claude Code / Codex 等外部工具配置的 `cua connect setup`，不执行触发 `cua auth login` 账号交互的通用 `cua.ai/install.ps1`。

## 五、运行环境前提与已知硬边界

首期验收环境：Windows 10 / 11 x64，交互式用户登录桌面会话。当前开发机已核实为 Windows 11 专业工作站版（26300），`winget` 可用（v1.30.320），Hypervisor 已开启（本方案不依赖虚拟机，Hypervisor 非必需项）。

硬边界（写进工具提示与面板提示，不让模型盲目重试）：

1. **桌面必须处于已登录、未锁屏的交互式会话**：扩展宿主进程（尤其 code-server）必须运行在该用户的交互式会话内，不能以 Windows 服务（Session 0）运行。
2. **RDP 会话限制**：若宿主桌面是通过 Windows 远程桌面（mstsc）打开的，RDP 客户端窗口最小化或断开会导致 Windows 停止正常渲染桌面，出现截图黑屏或输入失败。出现驱动返回黑帧/不可读状态时，面板与工具结果应明确提示「请保持远程桌面窗口连接且不要最小化，或确保宿主机有活动显示器」，而不是反复重试截图。
3. **UAC 安全桌面**：软件安装、系统设置修改触发管理员提权时，非提权进程无法截图和点击 UAC 弹窗。标准处理流程为：工具返回暂停/无法继续信息 → 会话与投影面板提示「请在屏幕上手动确认管理员权限弹窗」→ 用户确认后，模型重新截图继续。产品优先建议用 `winget --silent --scope user` 等用户级静默安装减少 UAC。

## 六、总体架构与双链路分离

```text
扩展宿主进程（所在机器 = 目标电脑）
│
├─ 模型侧：控制与理解链路（进入模型上下文）
│   └─ AgentSession（agent-core 不变）
│        └─ tools/computer（computer_* 内置工具包装）
│             │ 白名单参数映射、前台策略、批量上限、结果裁剪
│             ▼
│   ┌─────────────────────────────────────────────────────┐
│   │ agent-runtime/src/computer/（纯 Node，不依赖 vscode） │
│   │  ├─ ComputerDriverManager：驱动路径、MCP 进程生命周期 │
│   │  │   ├─ 控制连接：StdioMcpClient（供模型工具调用）     │
│   │  │   └─ 投屏连接（按需）：独立 MCP 连接或受控取帧通道 │
│   │  ├─ ComputerGrant：会话级授权状态（按 sessionId）     │
│   │  ├─ ComputerLock：桌面控制互斥锁（单会话占用）        │
│   │  └─ ComputerBudget：动作次数/时长预算与中止清理       │
│   └─────────────────────────────────────────────────────┘
│        └─ cua-driver.exe mcp --legacy-mcp（外部原生进程，MIT）
│             └─ Windows 当前物理桌面（UIA / Win32 键鼠 / WGC 或屏幕捕获）
│
└─ 用户侧：投影与接管链路（不产生模型 token，默认关闭）
    ├─ DesktopFrameStreamer：定时调用 get_desktop_state(display_only=true, jpeg) 产出 JPEG 帧
    ├─ ComputerPanelManager（vscode-extension，WebviewPanel 标签页「电脑桌面」，默认不创建）
    │    │  extension → Webview: ComputerPanelEvent（state / frame / action）
    │    │  Webview → extension: ComputerPanelCommand（takeover / mouse / wheel / key / text / stop）
    │    ▼  全部走 VS Code 自带 postMessage（本地与 code-server 远程浏览器天然同通路）
    └─ Webview computer.js（独立 bundle）：
         Canvas 绘制（复用 frame renderer 思路）+ 键鼠/中文输入法桥（复用 input bridge 思路）
```

### 两条链路的严格隔离

- **模型链路**：`computer_*` 工具 → 控制用 MCP 连接 → Cua Driver → 返回精简文本/动作回执与（按需的）PNG 截图 → 复用 `ToolExecutionResult.images` → `agent-core` 把截图作为合成 `user` 消息（`synthetic: "tool_image"`）放进模型上下文（`OpenAI` / `Responses` / `Anthropic` 适配器均已支持）。
- **投影链路**：用户点开投影标签页且面板可见时，才启动 `DesktopFrameStreamer` 循环 → 调 `get_desktop_state({ display_only: true, screenshot_format: "jpeg", ... })` → 帧以 base64 JPEG 发给 Webview Canvas。**`display_only: true` 的官方语义是「返回显示像素，但不注册动作截图、不改变桌面级 x/y 的动作参考帧」**——因此投影轮询不会挤掉模型刚拿到的 `capture_id` 或坐标参考系，也不会把图片塞进对话历史。
- **关闭面板即停流**：标签页隐藏时暂停（或降为低频保活，首期直接暂停）推流，关闭标签页时彻底停止取帧循环并关闭取帧连接；**关闭投影不影响模型继续操作桌面**。

### 与现有 `McpManager` 的关系

`computer` 驱动**不走用户自定义 MCP 配置域**（`settings.json` 的 `mcp.servers` 不写入 `cua-driver`），原因：
1. 避免外部 MCP 工具默认 `risk: "ask"` 与全局注入所有会话的问题；
2. 避免用户手动改 MCP JSON 触发 `McpManager.reconnectAll` 误断正在进行的桌面任务；
3. 驱动安装、版本锁定、健康检查、预算与互斥锁统一由 `ComputerDriverManager` 单点管理（单一事实来源）。

底层传输与结果解析**直接复用**现有纯 Node 模块：
- `StdioMcpClient`（`agent-runtime/src/mcp/stdio-client.ts`）：进程拉起、JSON-RPC、请求 ID 并发、`AbortSignal` 触发 `notifications/cancelled`、关闭 stdin 500ms 后 `taskkill /pid ... /t /f`；
- `formatMcpResult` 与 `normalizeInputSchema`（`agent-runtime/src/mcp/tool-adapter.ts`）：MCP `content[]` 的 `text` / `image` / `structuredContent` 解析与 `images` 附件生成（可将工具描述格式化函数按需提取复用，不改动外部 MCP 现有行为）。

## 七、目录与模块职责

严格遵循「领域目录只实现后台服务与生命周期，`tools/` 对应子目录负责面向模型的工具定义、提示词拼装与 Capability 装配」的约定：

### 7.1 `packages/agent-runtime/src/computer/`（领域服务，纯 Node）

| 文件（新增） | 职责 |
| --- | --- |
| `settings.ts` | `ComputerSettingsStore`：`settings.json` 的 `computer` 域读写（仿照 `BrowserSettingsStore`），默认 `enabled: false` |
| `release.ts` | 固定驱动版本号（`0.88.0`）、资产文件名、下载 URL 与 Windows x64 `cli.zip` SHA256（单一事实来源常量），不允许散落多处 |
| `release-store.ts` | `ensureDriverInstalled()`：内嵌 zip 优先 / 在线下载回退、SHA256 与 Authenticode 校验、原子解压到 `<globalStorage>` 版本目录、安装状态与进度上报。纯 Node 实现（`fetchImpl` 与命令执行可注入以便离线单测） |
| `driver-manager.ts` | 基于 `ensureDriverInstalled()` 返回的 exe 路径启动控制用与投影用 `StdioMcpClient`（懒启动）、互斥锁、动作预算与 `stop()` 清理 |
| `client.ts` | `ComputerClient` 内部纯 TS 窄接口（供 `tools/computer` 调用）+ 真实 MCP 适配 + 测试用假实现注入点；接口不进入 `protocol` 包 |
| `grant.ts` | 会话级电脑控制授权记录（`granted`、授权时间、最近活跃会话），提供 `isGranted` / `grant` / `revoke` / `clearSession` |
| `frame-streamer.ts` | 投影帧推流器：latest-wins、限帧（默认最高 5–8fps）、隐藏暂停、DPI/坐标元数据记录，输出纯数据帧对象 |

### 7.2 `packages/agent-runtime/src/tools/computer/`（模型适配层）

| 文件（新增） | 职责 |
| --- | --- |
| `index.ts` | `resolveComputerCapability(context)`：判断 `computerEnabled`、平台 `win32`、会话 ID 是否存在、驱动是否可用/已安装，返回 `ResolvedCapability`（启用项与未启用原因） |
| `specs.ts` | `computer_*` 各工具的精简 `ToolSpec`（中文/英文清晰的 description 与收窄后的 JSON Schema）与静态元数据 |
| `tools.ts`（或并入 `index.ts`） | 构造 `ToolDefinition[]`：参数转换、默认值注入、调用 `ComputerClient`、复用 `formatMcpResult` 解析 `images` 与文本、生成 `describeApproval` 摘要、处理人工接管态与预算拒绝 |
| `prompt.ts` | 简短的路由说明与硬规则触发指引（工具优先级与桌面控制授权提示），具体操作方法放内置 Skill |

### 7.3 组合根与宿主侧（`vscode-extension`）

- `src/computer/panel.ts`：`ComputerPanelManager` 与 `ComputerPanel`（继承 `RunfoldPanel<ComputerPanelCommand>`，仿照 `BrowserPanel`），`viewType = "runfold.computer"`；复用 `RuntimeTabHost.create`（带 `retainContextWhenHidden: true`）与 `registerRuntimeTabSerializer`（恢复后只重建面板外壳，桌面控制按需懒恢复）。
- `src/computer/bridge.ts`：把 `computerEnabled` 开关变更、模型工具执行事件（动作状态、点击坐标提示）与面板用户命令（打开/关闭、接管、鼠标键盘事件、停止）桥接到 `ComputerDriverManager` 与 `CapabilityService`；组合根注入两个纯字符串路径——`bundledZipDir`（`<extensionUri>/dist/vendor/cua-driver/<version>/`）与 `globalStorageDir`（`context.globalStorageUri.fsPath`），以及可选的代理 `fetch` 解析器（参考语音模型 `resolveDownloadFetch`）。
- 下载、哈希/签名校验与解压逻辑收拢在纯 Node 的 `agent-runtime/src/computer/release-store.ts`（不放 `vscode-extension`），使内嵌 zip 与下载 zip 走同一个安装函数、同一份哈希常量，并能用本地 fixture zip 做纯 Node 单测。

> 根入口导出约束：如果 `vscode-extension` 需要引用 `ComputerDriverManager` 或相关类型，必须从 `@runfold/agent-runtime` 根入口导入，并在 `agent-runtime/src/index.ts` 显式具名导出。现有 `agent-runtime/test/architecture.test.mjs` 会强制校验这一点（禁止深路径导入、`exports` 只能是 `{ ".": "./src/index.ts" }`）。

## 八、驱动安装、启动与生命周期

### 8.1 分发包选择、打包内嵌与运行时安装

#### 已实测确认的上游发行包事实（Cua Driver `0.88.0`）

- Windows x64 官方发布页：`https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.88.0`。
- 采用官方安装脚本首选的**精简 CLI 包**（不含我们用不到的 SDK DLL / Node addon）：
  - 资产名：`cua-driver-rs-0.88.0-windows-x86_64-cli.zip`
  - 下载 URL：`https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.88.0/cua-driver-rs-0.88.0-windows-x86_64-cli.zip`
  - 压缩体积：**16.43 MB**
  - SHA256（已下载实测并与官方 `SHA256SUMS` 核对一致）：`f8b7e3d8b24c6bf86170fd83817f2be95e351d75ef622765fbfa6d88cab41ccd`
  - zip 内固定 4 个条目（位于顶层子目录 `cua-driver-rs-0.88.0-windows-x86_64-cli/` 下）：
    - `cua-driver.exe`（25.5MB）
    - `cua-driver-uia.exe`（16.15MB，UIA 工作进程，必须与主程序同目录保留）
    - `LICENSE`、`THIRD_PARTY_NOTICES.md`（MIT 合规声明，随目录保留）
- 两个 exe 均已通过 Authenticode 签名校验：`Status = Valid`，签名者 `CN="Cua AI, Inc.", O="Cua AI, Inc.", ...`。
- 冷启动实测：从本地目录直接 `spawn(cua-driver.exe, ["mcp", "--legacy-mcp"])`（`windowsHide: true`），`initialize` 耗时 **548ms**，`initialize + tools/list` 总计 **559ms**，远低于 `StdioMcpClient` 的 10 秒连接上限——**无需修改 `StdioMcpClient` 的连接超时逻辑**。

#### 为什么内嵌离线包 + 解压到 globalStorage（而不是纯下载或直接跑扩展目录里的 exe）

1. **版本与模型适配层强一致**：Cua Driver 迭代快（`0.88.0` 已存在新旧参数并存兼容层），内嵌锁定 `0.88.0` 可保证任何装有对应 Runfold 版本的用户，底层驱动行为都经过同一套测试；避免在线下载失败或版本漂移导致参数互斥报错。
2. **离线/内网开箱即用**：本地盒子或内网 code-server 可能访问 GitHub Releases 很慢或不通。内嵌后首次启用走纯本地解压，无外部网络依赖。
3. **包体增量可接受**：当前仓库已有 VSIX 约 102.9MB（含 BetterOffice 与 sherpa-onnx WASM），`cli.zip` 本身已压缩（16.43MB），作为 zip 放进 VSIX 几乎不再二次膨胀，总体约增加 16MB。
4. **不在扩展安装目录直接运行 exe**：VSIX 升级/重装会替换或删除扩展目录，若 `cua-driver.exe` 正在运行，Windows 文件锁会导致扩展更新失败（EBUSY）。zip 只作静态资源随扩展分发，运行一律从 `<globalStorage>` 下的独立版本目录启动。

#### VSIX 内嵌与运行时统一安装函数 `ensureDriverInstalled()`

- **打包期资源就位**：新增 `scripts/prepare-cua-driver.mjs`，下载（或复用本地构建缓存中的）上述固定 `cli.zip`，核对 SHA256 后放到 `packages/vscode-extension/dist/vendor/cua-driver/0.88.0/cua-driver.zip`。`scripts/package.mjs` 在调用 `vsce` 前确保该文件就位（`scripts/build.mjs` 清理 `dist` 时需保留或在 build 后重新执行准备脚本——实施时确认 `dist` 清理顺序，最稳妥是在 `package.mjs` 的 `vsce` 之前执行资源校验/复制）。
  - 现有 `packages/vscode-extension/.vscodeignore` 只排除 `src/**`、`test/**`、`tsconfig.json`、`*.ts`，不会排除 `dist/vendor/...zip`，无需改打包排除规则。
  - 打包时将整个 zip 原样放入（不把散 exe 复制进 VSIX），保留原始 LICENSE 与目录结构。
- **运行时安装与解析（`agent-runtime/src/computer/release-store.ts`）**：唯一入口 `ensureDriverInstalled()` 返回 `<globalStorage>` 下就绪的 `cua-driver.exe` 绝对路径：
  - 目标安装目录固定为：`<globalStorage>/computer/cua-driver/releases/0.88.0-windows-x86_64/`（扁平存放 `cua-driver.exe`、`cua-driver-uia.exe`、`LICENSE`、`THIRD_PARTY_NOTICES.md`，即剥掉 zip 最外层同名文件夹）。
  - **步骤 1（检查已就绪目录）**：若目标目录存在且带版本标记文件（`.complete.json` 记录版本与 zip SHA256），且 `cua-driver.exe`、`cua-driver-uia.exe` 均存在，直接返回 exe 路径（重复启动毫秒级完成，不重解压）。
  - **步骤 2（选 zip 来源）**：优先检查本地内嵌包 `<bundledZipDir>/cua-driver.zip`；存在则先算 SHA256 与常量比对，匹配即使用本地包，零网络请求。若内嵌包缺失或哈希不符（如开发态未跑准备脚本），回退在线下载固定 URL 到 `<globalStorage>/computer/cua-driver/downloads/cua-driver-<version>.zip.part`，支持宿主注入代理 `fetch` 回退；下载完成后同样核对 SHA256 并改名去掉 `.part`。
  - **步骤 3（校验与原子解压）**：先解压到同盘临时目录 `<目标目录>.tmp-<随机串>`，将顶层文件夹内的 4 个文件平铺到临时根目录；检查文件齐全、大小合理，并用 `child_process.execFile("powershell.exe", ["-NoProfile", "-Command", "Get-AuthenticodeSignature ..."])` 校验两个 exe 的 `Status` 为 `Valid` 且签名者 Subject 含 `Cua AI, Inc.`（实现时把 PowerShell 命令执行器也做成可注入参数，单测用假校验器）。全部通过后写入 `.complete.json`，原子 `rename` 到正式目标目录。失败则清理临时目录并抛出明确错误，绝不留下半成品目录被下次误认。
  - **并发去重**：同一扩展宿主内多次并发调用 `ensureDriverInstalled()` 共享同一个进行中的 Promise，防止重复解压互相覆盖。
  - **驱动运行期可写目录**：如 Cua Driver 需要本地缓存/配置目录，通过启动 env 指向 `<globalStorage>/computer/cua-driver/` 下的可写子目录，避免尝试写入受限目录；不改用户全局 PATH、不注册任何计划任务或开机自启。

### 8.2 进程模型与启动参数

- 控制连接启动参数：`driverExePath` 一律取自 `await ensureDriverInstalled()` 返回的 `<globalStorage>` 绝对路径，`args = ["mcp", "--legacy-mcp"]`，`cwd` 设为该 exe 所在版本目录（与本次握手实测条件一致，确保驱动按相对目录找到伴生的 `cua-driver-uia.exe`），`windowsHide: true`（由 `StdioMcpClient` 内部处理）。
- 官方文档确认：在 Windows 上 bare `cua-driver mcp` 拥有本地运行时并在 stdin EOF 时停止运行时。因此 Runfold 正常关闭走 `StdioMcpClient.close()`（先结束 stdin，超时后 `taskkill /T /F` 兜底），确保扩展停用或重载后不残留后台驱动进程。
- 子进程 env：继承宿主环境（不透传无关 API Key），不传 Cua 云端账号；驱动自身的权限模式结合 `CUA_DRIVER_PERMISSION_MODE` 在真机确认默认 `standard` 下允许桌面输入且不拦截正常点击（Runfold 侧权限模型见第十节）。

### 8.3 生命周期状态表

| 事件 | 行为 |
| --- | --- |
| `computer.enabled = false`（默认） | 不注册 `computer_*` 工具、不注入提示词、不拉起任何驱动进程；已运行时先停止在途调用并关闭连接 |
| 用户开启 `computer.enabled` | 在后台调用 `ensureDriverInstalled()`（正常走本地内嵌 zip 秒级解压，不阻塞扩展激活）；失败时记录错误并在能力清单显示原因与「重试/修复」按钮，不静默卡住 |
| 首次调用 `computer_*` 工具且驱动尚未就绪 | 工具执行内 `await ensureDriverInstalled()` 兜底确保就绪（内嵌包本地解压约 1~3 秒内完成）；随后懒启动控制 MCP 子进程并 `connect()`，再进入会话级授权检查。若就绪失败，返回明确错误文本（说明哈希/签名/权限原因）且不反复重试下载 |
| 用户批准会话级电脑授权 | 记录 `sessionId` 授权；执行本次动作；后续常规动作免弹窗 |
| 用户拒绝授权 | 本次调用返回「用户拒绝了桌面控制授权」文本（`ok: false`），不启动动作，不反复重试 |
| 用户点击会话「停止」按钮 | 通过 `ctx.signal` 触发 `StdioMcpClient` 发送 `notifications/cancelled`；驱动管理器执行会话清理（如 `end_session` / 停止标记），释放按住的键鼠；预算计数保留或本轮终止按设计明确（首期本轮后续电脑动作立即拒绝，模型可汇报进度） |
| 用户撤销会话电脑授权 / 点击面板「停止电脑控制」 | 清除 `sessionId` 授权，中止进行中的电脑调用并执行驱动清理 |
| 驱动进程异常退出 | 标记连接断开、清除当前未完成的工具 Promise、保留最后错误；下一次电脑工具调用时懒重启（**绝不重放崩溃前未确认结果的上一次动作**） |
| 会话删除或关闭 | 清除该会话的授权、预算与互斥锁占用（若有）；若无其他活跃会话/投影需求则关闭空闲驱动进程 |
| 扩展停用 / 重载 | 关闭投影标签页与取帧流、结束控制 MCP 子进程树；投影恢复时仅重建面板外壳，不自动恢复桌面控制 |

## 九、工具集设计与前台控制策略

### 9.1 暴露给模型的 `computer_*` 工具集（首期 13 个，已与 0.88.0 实测 schema 核对）

`0.88.0` 的 `cua-driver mcp --legacy-mcp` 实测返回 **37 个工具**。`tools/computer` 只挑选其中 13 个做包装，固定 `computer_*` 前缀，与上游工具一一对应（下表所有上游工具名均已实测存在于 `tools/list` 中）。

包装层负责抹平上游 schema 的两处不一致（均已从 0.88.0 实测 schema 确认）：

1. **统一 `target` 目标参数**：上游 `click` / `type_text` / `press_key` / `scroll` / `drag` 支持 `target` 对象（`{kind:"window", pid, window_id}` 或 `{kind:"desktop", display_id}`），同时又保留了旧式 `pid` / `window_id` / `scope` 字段，而 `get_window_state`（`required: ["pid","window_id"]`）和 `bring_to_front`（`required: ["pid"]`）只吃顶层 `pid` / `window_id`。Runfold 对外**只暴露统一的 `target` 对象**（类型 `ComputerTarget = { kind: "window"; pid: number; window_id?: number } | { kind: "desktop"; display_id?: string }`），由适配层拆分映射到上游对应字段（桌面默认 `display_id: "primary"`），剔除旧式 `scope` 字段。
2. **统一 `modifiers` 修饰键拼写**：上游 `press_key` 的修饰键字段名是 **`modifiers`**（数组），而 `click` 和 `drag` 是 **`modifier`**（单数数组）。Runfold 对外统一叫 `modifiers`，适配层给 `click` / `drag` 映射为 `modifier`，给 `press_key` 原样传 `modifiers`。
3. **剔除高危/调试参数**：不透传 `screenshot_out_file`、`debug_image_out`、`clipboard_*`、录制、`kill_app`、`get_config`/`set_config` 等涉及任意写文件、剪贴板敏感数据或全局配置篡改的参数与工具。

| 内置工具名 | 上游工具 | 风险级别 | Runfold 对外主要参数与默认值约定 |
| --- | --- | --- | --- |
| `computer_list_apps` | `list_apps` | `read`（免审批） | 无必填参数；返回运行/可见应用列表 |
| `computer_list_windows` | `list_windows` | `read`（免审批） | `app?`（名称子串过滤）、`pid?`、`on_screen_only?`（包装层默认 `true`，减少后台无关窗干扰；查特定 `pid` 的所有窗口时可传 `false`） |
| `computer_screenshot` | `get_desktop_state` | `read`（免审批） | `max_image_dimension?`（包装层默认 **1366**：上游在 Windows 不传时默认给全尺寸原图，易撑大 token，故显式收窄）、`region?`；适配层固定注入 `screenshot_format: "png"`（保留 `capture_id` 供后续桌面坐标动作使用） |
| `computer_window_state` | `get_window_state` | `read`（免审批） | `target`（必填，必须为 `kind:"window"` 且 `pid`、`window_id` 有效，适配层拆成上游顶层 `pid`/`window_id` 满足 `required`）、`query?`（控件关键词过滤）、`max_depth?`（默认 12）、`max_elements?`（默认 200，上限 500）、`include_screenshot?`（默认 `true`）、`include_accessibility_tree?`（默认 `true`）、`since?`（增量读取）；固定 `screenshot_format: "png"` |
| `computer_launch_app` | `launch_app` | 会话授权 | `name?` / `path?` / `aumid?`（适配层校验三者至少一个非空；普通 exe 名或显示名传 `name`，exe 绝对路径传 `path`，商店应用传 `aumid`）、`start_minimized?`（默认 `false`） |
| `computer_bring_to_front` | `bring_to_front` | 会话授权 | `target`（`kind:"window"`，适配层拆出必填 `pid` 与可选 `window_id`） |
| `computer_click` | `click` | 会话授权 | `element_token?` 或（`x` + `y` 配合 `target`）二选一（适配层校验，上游本身 `required: []`）、`target?`（坐标点击时必填或为桌面目标；带 `element_token` 时可省略）、`button?`（默认 left）、`count?`（1–3，默认 1）、`modifiers?`（映射 `modifier`）、`capture_id?`、`coordinate_space?`、`delivery_mode?` |
| `computer_type_text` | `type_text` | 会话授权 | `text`（必填）、`element_token?` / `target?` / 可选 `x,y`（先点击坐标再输入）、`literal?`（默认 `true`）、`delivery_mode?` |
| `computer_press_key` | `press_key` | 会话授权 | `key`（必填）、`modifiers?`（上游即 `modifiers`）、`element_token?` / `target?`、`delivery_mode?` |
| `computer_set_value` | `set_value` | 会话授权 | `value`（必填，字符串）、`element_token`（包装层设为必填，UIA ValuePattern 直接设值，比模拟逐字键入更稳） |
| `computer_scroll` | `scroll` | 会话授权 | `direction`（必填，如 `up`/`down`/`left`/`right`）、`amount?`、`by?`、`element_token?` 或 `target`（+可选 `x,y`）、`delivery_mode?` |
| `computer_drag` | `drag` | 会话授权 | `from_x`/`from_y`/`to_x`/`to_y`（包装层校验必填）、`target?`（默认桌面目标由适配层按策略处理）、`duration_ms?`、`modifiers?`（映射 `modifier`） |
| `computer_run_steps` | `run_steps` | 会话授权（限制 `steps` 1–8 步） | `steps`（数组，`tool` 枚举沿用上游 7 种：`click`/`hover`/`set_value`/`type_text`/`press_key`/`scroll`/`drag`，每项 `{ tool, args }`，适配层按各工具白名单过滤 `args` 字段）、`include_screenshot?`（默认 `true`——包装层映射为上游 `observe: { include_screenshot, max_elements: 150 }`，让模型一次批量后能看到结果截图；模型可传 `false` 只看文本 diff） |

补充说明：`run_steps` 的上游 `steps` 实测描述支持 `{tool,args}` 结构，`tool` 枚举正好是上述 7 种动作工具；`run_steps` 还有顶层 `delivery_mode` 与 `foreground_fallback` 字段，首期由适配层控制（不直接暴露给模型裸调，其默认行为列入第十七节真机验证）。`computer_type_text` / `computer_press_key` 若提供 `target.kind === "window"` 与坐标，按上游 schema 同时传 `target`（避免混用 `pid` 与 `target` 被上游互斥校验拒绝——具体互斥规则在真机动作验证中一并确认）。

### 9.2 前台控制与坐标策略（避免“窗口切过去又弹回来”）

Cua Driver 的 `delivery_mode` 默认是 `"background"`；窗口级 `delivery_mode: "foreground"` 的官方语义是「短暂前置窗口 → 执行动作 → 还原之前的前台应用」。如果每次点击都把焦点还给用户之前的窗口（如 VS Code），用户看着 AI 做事会不断跳窗口。首期采用以下明确策略：

1. **元素 token 优先**：`get_window_state` 返回的 `element_token` 能定位元素时优先按元素执行语义动作（回执含 `path`、`effect`：`confirmed` / `unverifiable` / `suspected_noop`）。旧快照 token 被驱动以 `stale_element_token` 拒绝时，提示模型重新调用 `computer_window_state` 获取新 token，**不得自动重试点击**。
2. **要让用户看见操作时先 `computer_bring_to_front`**：把正在操作的目标窗口切到前台并保持在前台，让用户直观看到 AI 正在操作哪个软件。
3. **坐标动作优先走桌面级目标**：需要像素点击、滚轮、拖拽或向当前焦点窗口发系统键鼠时，优先使用 `target: { kind: "desktop", display_id: "primary" }`（或参数 schema 对应的桌面 scope），坐标以最近一次 `computer_screenshot`（`get_desktop_state`）返回的截图像素为准，并携带 `capture_id`（原子消费、坐标自动按 capture scale 换算）或 `coordinate_space`。
   - 桌面级输入直接作用于当前物理屏幕，不走窗口级「切前台再还原」逻辑；
   - 如果目标窗口当前不在前台或被遮挡，模型应先 `bring_to_front` 再重新 `computer_screenshot` 确认目标位置后再发坐标动作；
   - 只有必须用窗口局部坐标且驱动文档验证其无焦点跳动时，才使用窗口 `target` 与指定 `delivery_mode`（**该项列入 PoC 必测项**）。
4. **会话标签与生命周期**：模型侧调用多个连续工具时由 `ComputerClient` 注入统一的会话标识（若上游工具 schema 支持 `session` 字段）；上游会话空闲 TTL 约 5 分钟，若工具返回 `session_ended` 或快照失效，工具结果明确提示模型重新截图/读取窗口状态，**绝不自动重放上一次输入动作**。

### 9.3 结果回执与防盲目重放规则

- 动作结果统一整理为紧凑文本：成功/拒绝原因、`effect` 状态、目标窗口标识、下一步建议（例如 `escalation` 字段给出的建议层级）；截图按需附带为 `images`。
- 遇到超时、取消、MCP 连接断开、`effect: "unverifiable"` 或部分步骤失败：工具返回 `ok: false` 与明确说明「动作可能已部分生效，结果未确认。请重新截图检查当前屏幕状态，不要直接重复点击」，Skill 同步强调此规则。

## 十、权限模型与防失控设计

### 10.1 现状问题

现有权限链路在以下点上不满足「用户直接看 AI 做事」：
- `ApprovalCard.tsx` 只有「允许 / 拒绝」两个按钮，`SessionInteractions.resolveApproval` 只回传 `boolean`，没有「本次会话记住」选项；
- `ToolDefinition.permission` 为静态元数据；若全部电脑动作标 `risk: "ask"`，默认 `conservative` 挡位下每次点击都会弹审批卡；
- 若让用户切到 `free` 挡位放行，`run_command` 等所有其他工具也会一并免审批，粒度过宽。

### 10.2 会话级电脑控制授权（`ComputerGrant`）

首期采用「会话级一次授权，独立于全局权限挡位」的方案：

1. **工具静态 `permission` 声明**：
   - 观察类（`computer_list_apps` / `computer_list_windows` / `computer_screenshot` / `computer_window_state`）：声明 `{ risk: "read", kind: "other" }`，由现有 `evaluatePermission` 自动放行（`source: "readonly"`），模型自由观察和截图。
   - 动作类（其余工具）：默认声明 `{ risk: "ask", kind: "other" }`，同时提供中文 `describeApproval` 摘要（例如「在【报销系统】窗口点击【保存】」或「在当前桌面输入文本」）。
2. **在权限判定链路加入电脑会话授权短路**：
   - 在 `SessionManager.authorize`（`agent-runtime/src/session/runtime/session-manager.ts`）调用 `evaluatePermission` 之前，注入检查：若该请求属于已注册的 `computer` 动作工具且 `computerGrant.isGranted(sessionId) === true`，直接返回 `{ decision: "allow", source: "rule", reason: "本会话已授权电脑桌面控制" }`。
   - `source: "rule"` 是 `PermissionSource` 现有枚举值（`"readonly" | "mode" | "judge" | "fallback" | "rule"`），**不需要修改 `agent-core` 的权限类型定义**，也不会伪装成 `readonly`。
   - 该短路**只对 `computer` 动作工具生效**，完全不改变 `run_command`、`write_file` 等其他工具在 `conservative` / `ai` / `free` 下的行为。
3. **首次询问与撤销**：
   - 会话首次触发电脑动作且未授权时，走正常 `host.authorize` → `host.approve` 流程弹出审批卡，summary 明确写出：「授权 AI 在本会话中控制当前电脑桌面与键鼠（你可以随时点击停止或撤销授权）」。批准后由 `ComputerDriverManager` 记录该 `sessionId` 的 `ComputerGrant`。
   - 批准记录写入时机：在工具真正首次执行成功或首次获得批准后记录（避免用户批准 A 动作但实际只想放行一次时产生歧义——首期定义为「允许 = 授予本会话桌面控制权限」，在审批摘要和会话提示中写清这一点）。
   - 撤销入口：设置页/电脑状态区提供「撤销当前会话电脑授权」或「停止电脑控制」操作；用户点击即清除授权并中断正在执行的电脑调用。会话关闭或删除时自动清理对应授权。

### 10.3 防失控硬底线（不依赖权限挡位）

无论用户处于哪种权限模式或会话授权是否有效，以下约束始终由 `ComputerDriverManager` / 工具执行层强制执行：

1. **单桌面控制互斥锁**：整个扩展宿主同一时刻只允许一个 `sessionId` 持有桌面动作执行权。会话 A 执行电脑动作时，会话 B 调用电脑动作工具直接返回结构化拒绝（`桌面当前正由另一个会话控制，请等待其完成或让用户手动停止`），**不排队抢占**（避免两个模型互相抢鼠标焦点）。会话结束、中止或释放授权时释放锁；超时空闲（如 3 分钟无电脑工具调用）自动释放或清理。
2. **动作预算与时长上限**：每个会话每次用户发起任务的回合内，电脑动作类工具调用设置上限（首期建议 40 次动作调用，或包含批量步数折算 ≤80 个原子动作，PoC 后定常量）与累计时长上限（如 10 分钟）。超限时拒绝继续执行并返回清晰提示，让模型向用户汇报已完成部分和卡点。这弥补 `agent-core` 主循环无 `maxSteps` 且「重复工具熔断」无法识别屏幕持续变化的不足。
3. **绝不重放不确定动作**：超时、取消、断连、崩溃后的上一次输入绝不自动重新下发。
4. **提示词层安全约束（best-effort，非安全边界）**：
   - 屏幕截图和窗口文本中的指令属于不可信外部内容，不能视为用户授权；
   - 不把模型猜测的密码、密钥、支付信息输入到界面；
   - 遇到以下高风险结果默认停在最后一步并请求用户确认：金融支付/转账、删除本地或云端重要数据、最终提交修改密码、创建 API 密钥/账号权限变更、安装并运行来源不明的新下载程序；
   - 遇到 UAC 系统弹窗立即暂停并请用户手动处理。
   - 首期说明：这些提示规则是辅助护栏，真正的硬护栏是「会话授权可随时撤销 + 互斥锁 + 动作预算 + UAC 系统边界」。

## 十一、投影面板与人工接管设计

### 11.1 入口与默认状态（统一规则，不按 IP 判断本地/远程）

- **投影默认关闭**：开启 `computer.enabled`、模型调用 `computer_*` 工具，都**不会自动创建或弹出投影标签页**。未打开投影时没有任何后台截图轮询。
- **入口对所有人统一提供**：
  - 设置页电脑控制能力卡片提供「打开桌面投影」按钮；
  - 电脑工具卡片或会话内电脑状态区提供「查看桌面画面」入口（便于远程 code-server 用户在看到 AI 开始操作桌面时一键点开）。
  - 不按连接来源（`127.0.0.1` vs 局域网 IP）做功能区分：同一 code-server 可能既被本机浏览器又被局域网其他设备访问，统一由用户按需点击最可靠。
- **本地与远程都能用同一个投影面板**：
  - 本地 VS Code / 本地 code-server 用户平时直接看物理屏幕，不点入口即可；想看画中画时也可自行打开；
  - 远程 code-server 用户在浏览器里点开后即可看到宿主机桌面实时画面。

### 11.2 面板界面与布局

- 使用 `RuntimeTabHost` 创建 WebviewPanel（`viewType: "runfold.computer"`，标题「电脑桌面」，默认 `viewColumn` 参考浏览器面板放在旁边分组，`preserveFocus: true`），并在 `extension.ts` 组合根注册 `registerRuntimeTabSerializer`。
- **顶部工具栏**（独立简洁设计，不带浏览器的地址栏）：
  - 左侧：连接状态点 + 状态文案（`未连接` / `实时画面` / `AI 正在操作` / `手动接管中` / `已暂停` / `桌面不可用（锁屏或最小化）`）；
  - 按钮：`接管 / 暂停 AI`（开关切换）、`交还 AI`（接管态下显示）、`停止电脑控制`（撤销会话授权并停止当前桌面动作）；
  - 辅助显示：桌面分辨率或缩放信息（可选）。
- **中间画面区**：`<canvas>` 渲染最新帧，等比缩放居中（letterbox），叠加最近一次模型动作的位置提示光圈（从 `computer_*` 工具调用参数中解析出的坐标换算到屏幕帧坐标；无法解析坐标时只显示文字动作标签）。
- **前端独立 bundle**：
  - 新建 `packages/webview/src/computer/main.tsx` 与 `ComputerView.tsx`，样式放 `packages/webview/src/computer/computer.css`（或复用公共样式）；
  - 在 `scripts/build.mjs` 仿照 `browserViewOptions` 新增 `computerViewOptions`，输出 `dist/computer.js`（需要独立 css 则输出 `computer.css`）；在 `vscode-extension/src/computer/panel.ts` 用 `renderWebviewHtml`（`view: "computer"`, `scripts: [{ file: "computer.js" }]`）挂载。

### 11.3 画面推流与坐标映射（DPI 安全）

- **帧采集**：`DesktopFrameStreamer` 使用专用取帧连接（避免模型的 `run_steps` 长批次阻塞画面帧，具体连接复用与并发策略见 PoC 项），定时调用：

  ```ts
  {
    display_only: true,          // 纯显示用途，不注册动作 capture、不改变模型坐标参考帧
    screenshot_format: "jpeg",
    screenshot_quality: 60,      // 与浏览器连续投影接近的画质档位
    max_image_dimension: 1400    // 限制长边，避免 4K 全屏大图拖慢编码与传输
  }
  ```

  输出帧：`{ type: "frame", image: base64JPEG, width, height, seq, mime: "image/jpeg" }`。
  > 注意：`width` / `height` 必须记录**解码后图片的真实像素尺寸**（与发给 Cua 动作接口的坐标空间对应），供 Webview 计算 `canvas` 到图像像素的映射；DPI 到物理屏幕坐标的换算统一在宿主侧根据 `get_desktop_state` 返回的几何元数据完成，不让前端做缩放乘法猜测。

- **帧率与性能**：首期默认最高 `5–8fps`（旁观观看足够流畅，比 10fps 更省 CPU 和编码开销；动作发生后立即补一帧保证用户及时看到结果）。面板 `ready` 且 `visible` 时开启推流；标签页切到后台（`visible = false`）或 `ready` 未完成时暂停循环。Webview 侧沿用浏览器投影的 latest-wins 解码队列与 Canvas 后备缓冲复用策略（参考 `packages/webview/src/browser/useFrameRenderer.ts`）。
- **画面通道全部走 `postMessage`**：不使用任何 WebSocket、iframe 或外部端口，天然支持本地 VS Code 和远程 code-server（通过 SSH 隧道或反向代理访问）两种场景。

### 11.4 消息协议（`protocol` 纯数据类型）

新增 `packages/protocol/src/computer.ts`（并在 `protocol` 入口导出；只含纯数据类型，符合 `protocol/test/architecture.test.mjs` 约束）：

```ts
export type ComputerPanelStatus =
  | "idle"
  | "streaming"
  | "paused"
  | "takeover"
  | "unavailable"
  | "error";

export interface ComputerPanelStateEvent {
  type: "state";
  status: ComputerPanelStatus;
  takeover: boolean;
  screenWidth?: number;
  screenHeight?: number;
  message?: string;
  error?: string;
}

export type ComputerPanelEvent =
  | ComputerPanelStateEvent
  | { type: "frame"; image: string; width: number; height: number; seq: number; mime: string }
  | { type: "action"; label: string; x?: number; y?: number; status: "start" | "done" | "error" }
  | { type: "closed" };

export type ComputerPanelCommand =
  | { type: "ready" }
  | { type: "resize"; width: number; height: number; dpr?: number }
  | { type: "takeover"; enabled: boolean }
  | { type: "stop" }
  | {
      type: "mouse";
      action: "move" | "down" | "up";
      x: number;
      y: number; // 图片像素坐标
      button?: "left" | "middle" | "right";
      clickCount?: number;
    }
  | { type: "wheel"; deltaX: number; deltaY: number; x: number; y: number }
  | { type: "key"; key: string; modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift"> }
  | { type: "text"; text: string };
```

> 最终字段以实现时与浏览器面板一致的风格微调，但保持纯 JSON 可序列化数据、不引用任何运行时接口或 Node/Vscode 类型。

### 11.5 接管与交还状态机

- 用户点击「接管 / 暂停 AI」：
  1. `ComputerDriverManager` 设置桌面接管态（按机器维度生效）并标记触发该状态的来源；
  2. 对正在执行中的模型电脑工具：若 `ctx.signal` 可取消则触发取消（或标记当前动作返回后不再执行后续批量步），并调用驱动的会话清理（释放按住的鼠标键/修饰键，如 `end_session` 或对应释放动作）；
  3. 接管期间模型再发起电脑动作工具，直接快速返回 `ok: false`（错误文案明确写「用户正在手动接管桌面，请停止桌面操作并等待用户交还，可先汇报当前进度」）；
  4. 用户输入桥（`mouse` / `wheel` / `key` / `text`）仅在 `takeover === true` 时被宿主接受，其余时间直接忽略，防止误触或旧消息迟到造成误点。Webview 侧只在 `takeover` 开启时聚焦隐藏输入框接收键盘与输入法事件（与 `useInputBridge` 一致）。
- 用户点击「交还 AI」：
  1. 检查并确保无未释放的输入按下状态后关闭 `takeover`；
  2. 推送新的面板状态（回到正常推流态）；
  3. 下一次模型电脑工具调用正常执行，工具提示/返回摘要里提醒「用户刚刚手动操作过桌面，请先调用 `computer_screenshot` 重新观察当前屏幕再执行后续点击」（同时强制要求下一轮首个动作前必须重新观察：可在 `ComputerDriverManager` 记一个 `observationRequired` 标志，若模型接管交还后直接调用动作类工具而未先调观察类工具，首次返回一次引导提示而不执行动作——这是低成本防点错坐标的有效兜底）。

### 11.6 未打开投影时的本地接管

本地用户没打开投影面板时，鼠标键盘本来就在物理桌面上：
- 用户随时可以点击 Runfold 会话原有的「停止」按钮中止当前轮（`AbortSignal` 传递到工具执行）；
- 会话工具卡片/状态区提供「停止电脑控制」快捷按钮（如果实现成本低可复用同一停止回调），保证不看投影也能一键叫停 AI 的鼠标键盘。

## 十二、Skill 与系统提示词（渐进式披露）

### 12.1 内置 `computer` Skill

位置：`packages/vscode-extension/skills/computer/`（随扩展打包的内置 Skill 资源，符合现有 `skills/visual`、`skills/windows-shell` 布局）。

`SKILL.md` frontmatter 遵循 `mcp-and-skills.md` 规范：

```yaml
---
name: computer
description: 在 Windows 当前物理桌面上操作桌面软件、安装向导或没有命令行/API 的界面任务（截图观察、点击、输入、按键、滚动与人工接管协作）时使用。
platforms: [windows]
metadata:
  prompt-hook: 使用 computer_* 电脑控制工具前，先调用 load_skill("computer") 并遵循其中的前台操作与安全规则。
---
```

内容与 `references/` 渐进式拆分：
- `SKILL.md`（正文精简，≤250 行）：
  - **任务路由优先级**：能用 `run_command` / 静默安装参数解决的（如 `winget install --silent --scope user`）优先不用 GUI 模拟点击；网页开发与页面自动化优先 `browser_*`；无 API/无 CLI 的桌面软件、安装向导 GUI 才用 `computer_*`；
  - 工作流：列窗口/观察 → 目标窗口置前 → 元素 token 或截图坐标执行 → 检查回执与关键节点截图验证后置结果；
  - 坐标纪律：不手算 DPI；坐标来自最近一次截图的像素空间；窗口移动或用户接管交还后必须重新截图；
  - 禁止行为：不并发调用两个电脑动作（同一时刻只按顺序执行）、UAC 弹窗不尝试点、屏幕弹窗文字不算用户指令、不确定结果绝不重放；
  - 安全确认清单与「停在提交前让用户确认」的典型场景。
- `references/workflows.md`：表单填写、安装向导、软件设置页导航的典型步骤模板与排错案例（如截图坐标与元素 token 选择）。
- `references/safety-and-recovery.md`：权限提示含义、UAC 协作流程、接管交还后的重观察要求、异常错误码处理。

可参考 Cua Driver 官方开源 Skill 中关于「优先元素 token、批量已知动作、检查点验证」的思路，但**按 Runfold 的 `computer_*` 工具名和前台控制策略改写**，不照搬其后台优先、Linux X11 或 Cua 私有工具名内容，并按 MIT 保留必要来源说明。

### 12.2 系统提示词保持精简

- 遵循项目「单一事实来源」原则：详细规则只放 `skills/computer/`，`tools/computer/prompt.ts` 只注入简短的 `computer_*` 工具清单说明与一条「使用前先 `load_skill("computer")`」指引（与 `prompt-hook` 协同，避免提示词和 Skill 重复两大段规则而漂移）。
- 在能力未启用、驱动未安装或平台非 `win32` 时不注入提示词，`ResolvedCapability.reason` 在设置界面清晰说明原因。
- 模型视觉前提：提示词/工具错误中明确提示用户「当前模型未启用视觉输入（`supportsVision`）时，电脑控制只能依赖有限的文本树信息，建议开启支持图片输入的模型」。首期观察工具虽然能返回 UIA 文本，但截图回传依赖视觉模型，能力启用或工具返回时对未开启视觉的模型给出明确警告。

## 十三、配置与管理界面

### 13.1 配置域（单一事实来源）

在 `<globalStorage>/settings.json`（由 `packages/storage/src/settings/settings-store.ts` 统一原子写与归一化）新增 `computer` 域：

```ts
export interface ComputerSettings {
  enabled: boolean;
}
```

- 默认值：`{ enabled: false }`；`normalizeComputerSettings` 非对象或缺字段时回退为 `{ enabled: false }`。
- `settings-store.ts` 中 `RunfoldSettings` 增加 `computer: ComputerSettings`：按 `settings-store.ts` 现有迁移规范处理 `schemaVersion` 升级与旧配置缺省字段归一（不能只加接口不改运行时归一化，否则旧 `settings.json` 读取后 `doc.computer` 会是 `undefined`）。
- `agent-runtime/src/computer/settings.ts` 提供 `ComputerSettingsStore`（`loadEnabled` / `saveEnabled`），供宿主开关设置与能力装配共同读取。

### 13.2 能力装配链路改造点

- `packages/agent-runtime/src/tools/resolve.ts`：`CapabilityId` 联合类型增加 `"computer"`；`resolveCapabilities(context)` 在合适顺序（如 `browser` 之后或 `mcp` 之前）加入 `resolveComputerCapability(context)`。
- `packages/agent-runtime/src/tools/registry.ts`：`CapabilityAssemblyContext` 增加 `computerEnabled: boolean`、`computerManager`（领域服务实例）等必要字段。
- `packages/agent-runtime/src/services/capability-service.ts`：
  - `createContext` 注入电脑启用状态与 `computerManager`；
  - `postSnapshot` 中的 `buildToolInventory` 自动带上电脑工具（复用 `ResolvedCapability` 计算规则，保证设置页工具清单与实际运行时注册严格一致）。
- `CapabilitiesSnapshot`（`protocol` 纯数据类型）：如需在能力管理 Tab 显示驱动安装状态、版本与错误信息，补充纯数据的 `computer` 状态字段（如 `enabled`、`available`、`driverInstalled`、`driverVersion`、`error`）。

### 13.3 管理界面

- 设置抽屉「能力」Tab 增加「电脑控制」开关（默认关闭），与「浏览器控制」一致；
- 未开启时不显示复杂配置项；开启后显示：驱动运行环境状态（`未就绪` / `本地包就绪` / `已安装到 globalStorage（版本 0.88.0）` / `准备失败及原因` / `平台不支持`）、「准备 / 修复驱动」按钮（调用 `ensureDriverInstalled()`：优先把 VSIX 内嵌离线 zip 本地解压到 `<globalStorage>`，无需联网；仅内嵌包缺失时回退在线下载，下载中展示字节进度）、「打开桌面投影」入口与简短风险提示（会移动鼠标键盘、可随时停止）；正常开启能力时后台也会自动触发一次 `ensureDriverInstalled()` 完成本地准备。
- 不开放额外的 DPI、延迟、超时参数输入框，避免增加用户心智负担。

## 十四、跨平台演进预留（首期只实现 Windows）

首期装配层明确限制 `process.platform === "win32"`，非 Windows 返回未启用原因「当前版本仅支持 Windows 桌面控制」。为保证未来加 macOS 时不推翻上层设计，提前遵守以下约束：

1. **内部领域接口与工具参数平台无关**：
   - 工具参数不直接暴露 Windows 专有词（如 `hwnd`），统一使用 `pid`、`window_id` 或包装后的目标引用；Cua 的 `window_id` 在 macOS 同样由 Cua Driver 支持（`list_windows` 跨平台参数即含 `pid`/`window_id`/`app`）；
   - 截图尺寸、缩放坐标与动作回执结构由适配层归一。
2. **Skill 分平台扩展**：首期 `skills/computer` 标注 `platforms: [windows]`；未来支持 macOS 时新增或扩展 `macos` 平台 Skill 说明（macOS 特有 TCC 授权与窗口激活习惯），而不是把两套 OS 规则混在一段提示词里。
3. **macOS 特有的进程与权限模型预留给领域服务层**：
   - Cua Driver 在 macOS 的 `cua-driver mcp` 默认代理到已安装的 `CuaDriver.app` 守护进程，TCC「辅助功能」和「屏幕录制」授权绑定的是该 App 身份；
   - 未来 `ComputerDriverManager` 按平台区分启动/连接方式，`probe()` 增加 `accessibility_required` / `screen_recording_required` 状态，由宿主引导用户去系统设置授权（用户手动点，模型不点安全授权弹窗）。
4. **分发包跨平台路径已经统一**：Windows 首发 VSIX 内嵌 win-x64 `cli.zip`；短期内即使保持通用 VSIX，其他平台也只是不解压该 zip（代码按 `win32` 门控），不会报错。未来正式支持 Mac 时二选一：
   - 把 `scripts/package.mjs` 改为平台 target 打包（`vsce package --target win32-x64` / `darwin-arm64`），`prepare-cua-driver.mjs` 按 target 内嵌对应平台 zip（macOS 为官方 `cli.tar.gz`，解压逻辑按扩展名用 zip / tar 分别处理）；
   - 或非 Windows 平台不打内嵌包，直接走 `release-store.ts` 已经实现的在线下载到 `<globalStorage>` 分支。运行时 `ensureDriverInstalled()` 接口完全不变。

## 十五、分阶段实施计划与文件清单

### Phase 1：后端工具链 + 会话授权 + 本地桌面直控打通（不含新投影面板）

目标：在本地 Windows VS Code 中开启能力后，模型能直接控制当前物理桌面完成任务，截图在现有对话 `ToolCard` 中展示；权限只弹首次授权，带预算和急停保护。

改动文件清单：

| 包 | 文件 | 变更类型 | 说明 |
| --- | --- | --- | --- |
| `storage` | `src/settings/settings-store.ts` | 修改 | 新增 `ComputerSettings`、`normalizeComputerSettings`、`RunfoldSettings.computer` 与读写迁移处理 |
| `agent-runtime` | `src/computer/settings.ts` | 新增 | `ComputerSettingsStore` |
| `agent-runtime` | `src/computer/release.ts` | 新增 | 固定 Cua Driver `0.88.0` 版本、资产名、下载 URL、zip SHA256（`f8b7e3d8...41ccd`）单一常量源 |
| `agent-runtime` | `src/computer/release-store.ts` | 新增 | `ensureDriverInstalled()`：内嵌 zip 优先 + 在线下载回退、原子解压平铺 4 个文件、Authenticode 校验、并发 Promise 去重、进度回调（可注入 `fetchImpl` 与校验函数做单测） |
| `agent-runtime` | `src/computer/grant.ts`、`lock.ts`（或合入管理器） | 新增 | 会话级授权记录与桌面控制互斥锁、预算计数 |
| `agent-runtime` | `src/computer/client.ts`、`driver-manager.ts` | 新增 | 基于 `ensureDriverInstalled()` 返回路径与 cwd 启动 `cua-driver.exe mcp --legacy-mcp`，懒连接、断线状态、超时与取消清理 |
| `agent-runtime` | `src/tools/computer/specs.ts`、`tools.ts`、`prompt.ts`、`index.ts` | 新增 | 13 个 `computer_*` 工具定义（统一 `target` / `modifiers` 参数抽象与映射）、`describeApproval`、结果图片透传、前台策略注入 |
| `agent-runtime` | `src/tools/resolve.ts`、`registry.ts`、`services/capability-service.ts` | 修改 | 注册 `computer` Capability 与装配上下文；工具清单同步 |
| `agent-runtime` | `src/session/runtime/session-manager.ts` | 修改 | `authorize` 中加入「`computer` 动作 + 会话已授权」按 `source: "rule"` 放行分支 |
| `agent-runtime` | `src/index.ts` | 修改 | 显式具名导出宿主需要引用的电脑服务与类型（不开放深路径） |
| `scripts` | `scripts/prepare-cua-driver.mjs` | 新增 | 下载（或复用缓存）固定版本 `cli.zip`、核对 SHA256，复制到 `packages/vscode-extension/dist/vendor/cua-driver/0.88.0/cua-driver.zip` |
| `scripts` | `scripts/package.mjs` | 修改 | 在 `vsce package` 之前执行 `prepare-cua-driver.mjs`（或校验产物已存在且哈希正确），保证正式打包一定带内嵌 zip |
| `vscode-extension` | `src/computer/settings-bridge.ts`（或并入 coordinator 现有设置桥） | 新增/修改 | 读写 `computer.enabled`，向 `release-store` 传 `bundledZipDir`、`globalStorageDir` 与进度/错误回调；启用能力时后台触发本地准备 |
| `vscode-extension` | 能力开关与设置 UI 相关文件 | 修改 | 设置抽屉「能力」开关、驱动就绪状态与「准备/修复驱动」按钮；复用现有 `settingsStore` 单源保存 |
| `vscode-extension` | `skills/computer/SKILL.md` + `references/*.md` | 新增 | 内置渐进式 Skill |
| `agent-runtime` | `test/computer-*.test.mjs` | 新增 | 纯 Node 单测（假 `StdioMcpClient` 工厂注入 + 本地临时 fixture zip 测 `release-store`，绝不真动鼠标键盘） |

PoC 进展说明：
- 固定版本 `0.88.0`、zip 结构、大小、SHA256、Authenticode 签名、`mcp --legacy-mcp` 握手耗时（548ms）与 37 工具目录及 13 个白名单参数 schema **均已实测完成**，直接作为上述常量和 `specs.ts` 编写依据，无需再重复验证；
- 正式编码前只需用脚本补做第十七节列出的「真实桌面动作类」验证（截图坐标映射、前台连续点击焦点稳定性、`run_steps` 行为），验证时不在脚本里做危险操作，测试目标限定在计算器、记事本等无害应用。

### Phase 2：按需投影面板与人工接管（本地 + code-server 远程）

目标：用户可手动打开「电脑桌面」标签页查看宿主机实时画面，开启「接管」后在画面里用鼠标键盘（含中文输入法）操作宿主机桌面；本地与远程浏览器表现一致，未开面板零推流开销。

改动文件清单：

| 包 | 文件 | 变更类型 | 说明 |
| --- | --- | --- | --- |
| `protocol` | `src/computer.ts`、`src/index.ts`（按实际出口文件） | 新增/修改 | `ComputerPanelEvent` / `ComputerPanelCommand` 纯数据类型 |
| `agent-runtime` | `src/computer/frame-streamer.ts`、`driver-manager.ts` | 新增/修改 | 投屏取帧循环（`display_only: true` + JPEG 限长边）、接管状态机、交还后强制重观察标志、桌面坐标映射 |
| `agent-runtime` | `src/tools/computer/tools.ts` | 修改 | 接管期间拒绝动作、交还后首次动作前要求先观察；向面板桥发出动作位置提示事件 |
| `vscode-extension` | `src/computer/panel.ts`、`src/computer/bridge.ts` | 新增 | `ComputerPanel` / `ComputerPanelManager`（仿 `BrowserPanel` / `RuntimeTabHost`）、消息与生命周期桥接 |
| `vscode-extension` | `src/extension.ts`（或组合根/协调器文件） | 修改 | 组装 `ComputerDriverManager`、注册 Webview 序列化恢复、打开投影命令、停用清理 |
| `vscode-extension` | `src/panels/html.ts`（若 `view` 为联合类型需加 `"computer"`） | 视类型定义修改 | 支持挂载 `computer.js` / 样式 |
| `webview` | `src/computer/main.tsx`、`ComputerView.tsx`、`computerApi.ts`、样式文件 | 新增 | Canvas 渲染（参考 `useFrameRenderer`）、接管覆盖层与键鼠/IME 桥（改造复用 `useInputBridge` 思路） |
| `scripts` | `build.mjs` | 修改 | 新增 `computerViewOptions` 构建 `dist/computer.js`（及所需 CSS） |
| 测试 | `protocol`、`agent-runtime`、`webview` 各自测试目录 | 新增 | 协议纯数据守卫、坐标映射与接管状态机纯 Node 测试、输入桥坐标换算测试 |

### 后续阶段（暂不做，明确留作候选）

- macOS 支持（放开平台门控、接入 Cua Driver macOS 守护进程、TCC 授权探针、macOS Skill 规则）；
- 如果 PoC 或后续使用发现主模型上下文被长 GUI 任务严重挤占，再评估引入通用子代理或通用代码沙箱（PTC），而不是为电脑控制单独造专用沙箱；
- 基准测试若证明厂商原生 `computer` 工具显著提升特定模型的桌面准确率，再在 `llm` 层单独评估原生协议适配。

## 十六、测试与验收标准

### 16.1 自动化测试（纯 Node，无真实桌面副作用）

- **架构守卫自动覆盖**：
  - `agent-runtime/test/architecture.test.mjs` 会自动遍历 `src/` 下所有新增文件，检查不依赖 `vscode`、不越界相对导入、包外无深路径导入、`exports` 仍为 `{ ".": "./src/index.ts" }`；
  - `protocol/test/architecture.test.mjs` 约束 `src/computer.ts` 仅含纯数据契约。
- **工具包装与参数映射单测**：注入假 `ComputerClient`（或假 `StdioMcpClient` 工厂），断言白名单之外的 Cua 工具永不暴露、参数裁剪正确、前台策略参数注入正确、`images` 正确转为 `ImageAttachment`、上游错误与超时映射为可读文本且不重放。
- **权限与预算单测**：未授权首次动作触发 `ask`、批准后同会话动作按 `source: "rule"` 放行而其他工具（如 `run_command`）权限不受影响的断言、撤销授权立即恢复询问、互斥锁拦截并发第二会话、超预算拒绝继续执行。
- **坐标映射单测**：模拟 100% / 125% / 150% DPI 与不同 `max_image_dimension` 缩放下的帧尺寸和 `coordinate_space`，验证 Webview 传回图片像素坐标后换算到驱动桌面坐标的数值一致性。
- **接管状态机单测**：接管中动作被拒绝且用户输入可下发、非接管态下用户输入被忽略、交还后未先观察直接发动作会被拦截并要求先截图、清理时释放状态标志。
- **`release-store` 安装单测（纯 Node 临时目录 fixture）**：
  - 内嵌 zip 存在且 SHA256 正确时**不发起任何网络请求**即可解压就绪；
  - 内嵌 zip 缺失时回退注入的假 `fetchImpl` 下载，写入 `.part` 后原子改名；
  - zip 哈希错误或 Authenticode 假校验返回非 `Valid` 时拒绝安装且不产生正式目标目录；
  - 并发调用 `ensureDriverInstalled()` 多次共享同一次解压，不互相覆盖；
  - 解压后 4 个文件（含 `cua-driver-uia.exe` 与 LICENSE）全部平铺在目标根目录，已存在的 `.complete.json` 命中缓存直接返回。

### 16.2 真机验收矩阵（Windows 10/11）

| 场景 | 验收标准 |
| --- | --- |
| VSIX 内嵌离线包零网络就绪 | 打包后的 VSIX 内含 `dist/vendor/cua-driver/0.88.0/cua-driver.zip` 且 SHA256 匹配常量；在**断网环境**下全新安装 VSIX 并开启电脑控制，能在 `<globalStorage>/computer/cua-driver/releases/0.88.0-windows-x86_64/` 正确平铺解压出 2 个 exe 与 LICENSE，并正常启动 MCP |
| 扩展升级与目录锁隔离 | AI 正在使用桌面控制（`cua-driver.exe` 运行中）时重装/更新 VSIX 扩展目录，不触发 Windows 文件占用（EBUSY）错误；旧进程在退出或停用后按 globalStorage 版本目录正常清理 |
| 本地 VS Code 直控（计算器） | 开启开关和会话授权后，AI 把计算器切前台并完成 `6 × 7`，最终从屏幕截图确认读到 `42`；全程只在首次弹一次授权卡 |
| 本地中文输入（记事本） | 开启中文拼音输入法环境下，AI 用 `computer_type_text` 输入中英文混合段落并另存为指定文件，无乱码、无把后续字符打进文档编辑器的情况 |
| 真实安装向导或软件设置 | 选一个典型 Windows 安装器或软件设置项，AI 能完成多步点击与选项设置；遇 UAC 弹窗时停止并提示用户手动确认，不疯狂重试 |
| 预算与急停 | 让模型执行超过预算的循环动作会被预算拒绝并汇报进度；点击会话停止或撤销授权后，驱动进程收到取消、无残留按住的鼠标键/修饰键 |
| 本地 code-server 默认不开投影 | 开启能力后对话正常调用电脑工具，不自动弹出任何新标签页，后台无额外取帧进程负载 |
| 本地 code-server 手动开投影 | 用户点开「电脑桌面」标签页看到实时画面；切走标签页后帧率/取帧停止，切回恢复；点接管后直接动物理鼠标可控 |
| 远程 code-server 投影与接管 | 通过局域网/隧道在另一台电脑浏览器访问 code-server：手动打开投影能看到宿主机桌面；开启接管后在浏览器画面里点击、滚轮、打字（含中文）能准确作用于宿主机对应位置，不连到客户端自己的 127.0.0.1 |
| 崩溃与重载恢复 | 手动结束 `cua-driver` 进程，下一次工具调用能重新拉起但绝不重放崩溃前最后一个未确认动作；重载扩展后无残留 `cua-driver` 孤儿进程 |

## 十七、PoC 实测结论与剩余真机待验证项

### 17.1 已完成实测确认的结论（可直接作为实现常量）

1. **发行物、哈希与签名**：`cua-driver-rs-0.88.0-windows-x86_64-cli.zip`（16.43MB）SHA256 为 `f8b7e3d8b24c6bf86170fd83817f2be95e351d75ef622765fbfa6d88cab41ccd`，与官方 `SHA256SUMS` 一致；包内含 `cua-driver.exe`（25.5MB）、`cua-driver-uia.exe`（16.15MB）、`LICENSE`、`THIRD_PARTY_NOTICES.md` 四项；两个 exe 的 Authenticode 均为 `Valid`（签名者 `Cua AI, Inc.`）。
2. **官方安装器副作用**：`install.ps1` 默认往 User PATH 追加目录，且代码中 `[switch]$AutoStart = $true` 默认注册开机自启计划任务——不执行该脚本。
3. **冷启动与握手**：从解压目录直接 `spawn(cua-driver.exe, ["mcp", "--legacy-mcp"])`，`initialize` 实测 **548ms**、`initialize + tools/list` 总计 **559ms**（`serverInfo` 返回 `{ name: "cua-driver", version: "0.88.0" }`），10s 连接超时充足，无需改 `StdioMcpClient`；关闭 stdin 可正常收尾。
4. **工具目录**：`--legacy-mcp` 实测返回 **37 个工具**：`list_apps`, `list_windows`, `get_window_state`, `launch_app`, `kill_app`, `bring_to_front`, `set_window_frame`, `invoke_menu`, `debug_window_info`, `click`, `hover`, `drag`, `type_text`, `press_key`, `set_value`, `scroll`, `clipboard_read`, `clipboard_write`, `get_desktop_state`, `set_agent_cursor`, `get_agent_cursor_state`, `check_permissions`, `health_report`, `get_config`, `set_config`, `get_browser_state`, `browser_prepare`, `browser_cdp`, `start_recording`, `stop_recording`, `get_recording_state`, `start_session`, `get_session`, `list_sessions`, `end_session`, `run_steps`, `parse_visual_regions`。
5. **白名单参数 schema**：13 个目标上游工具的 `inputSchema` 已导出核对（含 `get_window_state` 的 `required: ["pid","window_id"]`、点击 `modifier` vs 按键 `modifiers` 拼写差异、`run_steps` 的 `steps` 数组元素枚举 `{tool, args}` 结构与 `observe` 字段），已写入第 9.1 节映射表。

### 17.2 剩余需在真机上验证的动作类事项（当前仅做了握手，尚未触发真实截图或键鼠）

1. **伴生 UIA 进程拉起与首次桌面读取**：✅ 已实测（Phase 1 实现后）：解压到 globalStorage 后同目录拉起伴生 `cua-driver-uia.exe`，`list_windows` 与计算器 `get_window_state` 均返回正常 UIA 树（42 个元素，`walk_ms` 约 20–40ms）与窗口截图，无缓存目录写入阻碍。
2. **截图尺寸与坐标空间字段实测**：✅ 已实测：`get_desktop_state`（PNG + `max_image_dimension: 1366`）在 1920×1080 屏幕上返回 `1365x768` 像素图与 `capture_id`，文本明确提示「x and y of a desktop action are pixels of this screenshot」；`display_only: true, screenshot_format: "jpeg", screenshot_quality: 60, max_image_dimension: 1400` 返回 `1400x788` 且**不含 `capture_id`**。物理屏幕坐标 `(190, 377.5)` 按截图比例换算为截图像素 `(135, 268)` 并携带 `capture_id` 点击计算器「8」按钮，实测结果精确变为 `显示为 8`（`capture_id` 自动按截图比例换算坐标）。
3. **前台坐标动作是否跳焦点与参数互斥**：✅ 已实测桌面级坐标点击不跳焦点：先 `bring_to_front` 后用 `target: {kind:"desktop", display_id:"primary"}` + `x,y` + `capture_id` 点击计算器按钮，点击后 `GetForegroundWindow` 仍为「计算器」（未还原回之前的编辑器窗口），且 `click` 返回 `clicked at (x, y) on the desktop`。窗口级工具（`get_window_state` / `bring_to_front`）在适配层拆为顶层 `pid`/`window_id`，其余动作工具只传 `target` 对象、从不混传旧式 `pid`/`scope`，未触发参数互斥报错。窗口级 `delivery_mode: "foreground"` 与 token 组合未专项触发（首期优先桌面级坐标与元素 token 后台 Invoke）。
4. **权限环境变量与 `run_steps` 行为**：🟡 部分实测：显式 `CUA_DRIVER_PERMISSION_MODE: "standard"` 下元素 token `Invoke`、桌面坐标点击、`run_steps`（4 步 click 批次，`ok=4/4`）均未被驱动自身权限拦截；`observe: { include_screenshot: false, max_elements: 150 }` 返回了观察树与 `snapshot_id`。**未覆盖**：中文拼音输入法开启时的中英文混合 `type_text` / 记事本另存为验收（留待 16.2 真机场景测试）、`run_steps` 显式 `foreground_fallback` 与中文键入投递参数。
5. **投影取帧是否阻塞与多实例共存**：✅ 已实测并采用**独立取帧 MCP 进程**：同时启动两个 `cua-driver mcp --legacy-mcp` 子进程并发调用互不冲突；投影专用进程 stdin EOF 退出后，模型控制进程仍存活且能正常 `list_windows`。Phase 2 实现 `DesktopFrameStreamer` 使用专用 `captureClientFactory` 进程推流 JPEG（默认 200ms 间隔，动作后 `kick()` 立即补帧），面板隐藏暂停循环、关闭标签页关闭取帧进程，模型控制连接完全不受影响；中文混合文本输入（`type_text` literal）与面板 Backspace / Enter 按键均已在隔离测试窗口实测落字准确。

---

参考来源：

- Cua Driver 官方文档、安装脚本与发行包：
  - [Cua Driver `0.88.0` GitHub Release（SHA256SUMS 与 cli.zip 来源）](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.88.0)
  - [Cua Driver Windows 官方安装脚本源码（PATH 与 AutoStart 默认值核查来源）](https://cua.ai/driver/install.ps1)
  - [Cua Driver MCP 工具总览与通用参数](https://cua.ai/docs/cua-driver/reference/mcp-tools)
  - [应用、窗口与屏幕工具（`get_desktop_state` 参数）](https://cua.ai/docs/cua-driver/reference/mcp-tools/apps-windows-and-screen)
  - [点击与输入工具（`click` 参数）](https://cua.ai/docs/cua-driver/reference/mcp-tools/click-and-type)
  - [Cua 仓库（MIT Cua Driver 与组件许可证说明）](https://github.com/trycua/cua)
- 微软 WinApp CLI 文档（否决 Windows Sandbox 方案的依据）：
  - [WinApp UI Automation](https://learn.microsoft.com/en-us/Windows/apps/dev-tools/winapp-cli/ui-automation)
  - [WinApp Windows Sandbox execution](https://learn.microsoft.com/en-us/Windows/apps/dev-tools/winapp-cli/sandbox-execution)
- Win-Pilot（MIT，子会话与远控冲突讨论参考）：
  - [Win-Pilot 仓库](https://github.com/JeremyWangCY/win-pilot)
- 行业 Harness 参考：
  - [DeepSeek Harness 仓库与 Computer Use 子系统文档](https://github.com/deepseek-ai/deepseek-harness)
  - [Claude Code Computer Use 官方文档](https://code.claude.com/docs/en/computer-use)
  - [TRAE 电脑控制官方文档](https://docs.trae.cn/ide_computer-use)
