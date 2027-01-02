# Runfold 顶层架构审核：七包架构与会话可靠性

> 评审日期：2027-01-02 · 基线：审核时的工作区（HEAD `78c5823`） · 状态：评审记录，整改建议尚未实施。上一轮五包评审见 `docs/architecture.md`。

**结论：保留七个工作区包，先修复会话执行、关闭和恢复三条路径，再调整 Runtime 内部分层。** 当前架构适合以 VS Code / code-server 为宿主的个人编程助手。综合评价 **8.3 / 10**，是基于产品定位的工程判断，不是测试通过率。

| 优先级 | 本轮发现 | 证据 | 下一步 |
|---|---|---|---|
| P1-01 | 客户端离线写入被拒后，仍可能执行 Agent | 模拟离线错误后模型调用 1 次 | 明确请求准入条件，拒绝时恢复草稿 |
| P1-02 | 运行中关闭会话与空闲关闭的清理行为不同 | 浏览器清理回调分别为 0 次、1 次 | 统一会话资源释放入口 |
| P1-03 | 手动技能命令的实时历史与回放历史不同 | 展开的技能正文回放后变成原始命令 | 分开保存展示输入与有效模型输入 |
| P2 | Runtime 接口过宽、依赖面板语义，扩展停用缺少可等待的收尾流程 | 代码审查 | 先补异步关闭，再收窄接口 |
| P2（条件性） | 单令牌和共享凭据仅适合可信设备 | 存储规格与实现 | 团队化或公网部署前重设信任边界 |

前三项在 Node 环境以替身验证了具体代码路径，并非真实断网、浏览器进程或 VS Code 重启的端到端复现。验证范围及命令见第五节。

## 一、当前架构

### 1. 包间依赖

采用模块化单体。宿主负责创建和连接对象；Agent 循环在扩展宿主的 Node.js 进程执行。`local`、`client`、`server` 改变存储与同步方式，不会把 Agent 调度迁到中心服务器。

下图箭头表示工作区包的直接依赖，不表示运行时消息方向。虚线为仅类型引用。

```mermaid
flowchart TB
    EXT["vscode-extension · 宿主装配"] --> RT["runtime · 应用编排"]
    EXT -->|资源清单| UI["webview · React 界面"]
    EXT -.-> PRO["protocol · 数据契约"]
    UI --> PRO
    UI --> CORE["core · 推理内核"]
    RT --> STORE["storage · 存储与同步"]
    RT --> PRO
    RT --> CORE
    RT --> LLM["llm · 模型 SDK"]
    STORE --> PRO
    STORE --> CORE
    PRO -.-> CORE
    CORE -.->|仅 contract 类型| LLM
```

| 包 | 应保持的边界 | 评价 / 10 |
|---|---|---:|
| `core` | `Session`、`Turn`、`Step`、上下文与工具管线；不依赖宿主或具体模型实现 | 9.0 |
| `llm` | 独立拥有模型契约，分开管理 API 协议、厂商预设、鉴权与额度 | 9.0 |
| `runtime` | 编排会话、权限、能力与应用服务；控制对外接口和内部依赖 | 7.5 |
| `protocol` | 描述跨边界数据；接收方仍须校验不可信输入 | 8.5 |
| `storage` | 文件、JSON 文档、JSONL、附件、HTTP 及同步机制；不决定 Agent 能否执行 | 8.0 |
| `vscode-extension` | 对接 IDE，装配 Runtime 与界面，管理宿主资源 | 8.0 |
| `webview` | 展示、输入、视图状态；通过宿主消息与 Runtime 协作 | 8.0 |

### 2. 一次对话如何运行

```mermaid
sequenceDiagram
    participant UI as Webview / 宿主
    participant R as SessionManager / PromptRunner
    participant C as Core
    participant M as 模型与工具
    participant T as TurnRecorder
    participant S as SessionStore
    UI->>R: send_prompt（requestId）
    R->>S: appendUser（原始输入）
    R->>R: 装配模型、能力和宿主，展开手动技能
    R->>C: beginTurn / run
    loop 直到完成、取消或出错
        C->>M: 构建上下文并请求模型
        opt 有工具调用
            C->>M: 权限判断、必要时审批、执行工具
        end
        C-->>T: 经 Runner 转发运行事件和已关闭的 Step
        T-->>UI: 增量事件
        T->>S: 追加 Step、工具结果或 turn_end
    end
    R->>T: flush，等待本轮写入任务结束
    R->>R: 解除 busy
    R->>T: releaseTerminal
    T-->>UI: done / aborted / error
```

这里的 `flush()` 表示写入任务已结束，不保证每项写入都成功。`TurnRecorder` 会记录持久化失败并通知用户。这个差别直接影响客户端离线时的行为。

### 3. 上一轮建议已落地的部分

- **内核与宿主分离。** 已从扩展中提取 `runtime` 和 `storage`。Core 内部由 `session` 单向编排 `context`、`tool`，两者互不依赖；`shared` 为基础层。
- **模型接入独立。** Core 只引用 `@runfold/llm/contract` 类型。增加兼容厂商时优先扩充预设，协议发生变化时再增加适配器。模型来源、目录和额度服务已从宿主装配中拆出。
- **能力状态统一。** `packages/runtime/src/tools/resolve.ts` 统一解析 Core、Web、Browser、Computer、Office、Skills、MCP 七类能力，注册表、系统提示词和设置页清单共用解析逻辑。
- **回放与实时执行共享部分逻辑。** `packages/core/src/session/history.ts` 的 `buildStepMessages()` 统一构建模型回复、工具结果和工具图片消息。用户输入变换仍有例外，见 P1-03。
- **架构约束可测试。** 会话消息入口对审批响应、权限模式等字段做运行时校验。`packages/runtime/test/architecture.test.mjs` 和 `packages/protocol/test/architecture.test.mjs` 检查包依赖、公共入口及 Core 内部分层；这些检查不能代替跨层行为测试。

## 二、优先修复的三个问题

### P1-01　客户端离线写入被拒后仍会调用模型

**规则与实现的差异。** `docs/spec/storage-modes.md` 第 8.5、8.6 节要求客户端离线时只能读取缓存，不能新建会话或发送消息。`docs/persistence.md` 则允许一般持久化故障时继续在内存中对话。两者需要区分适用场景。

`packages/storage/src/remote/session-transport.ts` 在离线写入时抛出 `OfflineSessionError`。`packages/runtime/src/session/run/prompt-runner.ts` 的 `executePrompt()` 捕获 `appendUser()` 的异常，调用 `reportPersistError()` 后仍继续装配并执行模型。这可能使外部操作发生而没有对应的用户记录。

**模拟方法与观察：** 用可读取的配置和 Mock 模型运行 `PromptRunner`，令存储替身在追加时抛出 `OfflineSessionError`。收到错误通知，但模型仍调用 1 次，回放中没有用户输入。未执行真实外部工具。

**建议：** Runtime 在接收新会话或新请求时判断当前模式与写入权限。预检通过后若首次追加仍收到明确的离线拒绝，也应终止该请求，复用带 `requestId` 的拒绝回执。已经开始执行后才断网是另一类故障，不能把结果不确定的写入当成从未执行并自动重跑。

**验收标准：**

- [ ] 客户端离线可读缓存，但不能新建会话或发送消息；模型和工具调用次数均为 0。
- [ ] 从预检到首次追加之间断网时，界面撤销乐观消息，恢复文本、图片与上下文，不遗留忙碌状态。
- [ ] 本地模式的一般落盘失败仍按既有策略告警并继续；远端写入结果不确定时保留对账逻辑。

### P1-02　运行中关闭会话没有走完整的浏览器清理路径

`docs/browser-control.md` 要求会话关闭或删除时关闭对应浏览器上下文及投影面板。`packages/runtime/src/session/runtime/session-manager.ts` 的 `handlePanelDispose()` 只在会话空闲时调用 `closeBrowserSession()`。运行中关闭时先取消执行，待 `PromptRunner` 收尾后经 `releaseRuntime()` 移除运行时，后者没有调用浏览器清理接口。

**模拟方法与观察：** 注入面板替身及带计数器的 `closeBrowserSession()`，分别模拟空闲关闭和忙碌关闭后释放。两条路径最终都没有剩余 Runtime，但清理调用次数分别是 1 和 0。该结果证明清理回调缺失，不等同于浏览器进程永久泄漏；浏览器另有空闲回收机制。

**建议：** 把面板关闭、运行结束后的延迟回收、删除会话归入统一且可重复调用的释放流程。先取消执行并解除等待中的交互，再等待本轮收尾，释放媒体和浏览器资源。桌面授权按关闭、删除、停用各自的策略处理。清理旧实例时核对实例身份，避免误关已重开的同名会话。

**验收标准：**

- [ ] 空闲关闭和运行中关闭都对关联浏览器执行一次清理，审批、提问和图片请求不再挂起。
- [ ] 重复关闭或关闭后立即重开不会重复释放，也不会清理新实例或独立手动浏览器。
- [ ] 清理某项资源失败时有日志，其余资源仍能释放。

### P1-03　手动技能命令在恢复后丢失展开内容

`packages/runtime/src/session/run/prompt-runner.ts` 先保存用户原文，随后通过 `packages/runtime/src/session/run/skill-command.ts` 的 `expandSkillCommand()` 展开技能，再将结果交给 Core。恢复时，`packages/core/src/session/history.ts` 的 `buildModelHistory()` 从原始 `event.content` 重建输入，没有当时的展开内容。

**模拟方法与观察：** 注册返回固定说明的 `demo` 技能，发送 `/demo test`，比较 `Session.messages` 与根据记录重建的模型历史。实时输入包含技能正文与请求 `test`，恢复输入只有 `/demo test`。因此即使界面看起来相同，后续模型获得的历史也可能不同。

**建议：** 将用户原文、实际模型输入和必要的技能版本信息区分开。界面保留原文；若要求模型历史一致，保存展开结果快照或能稳定还原它的版本化引用。不要在回放时直接读取最新技能文件。引入快照前评估敏感内容、同步范围和存储成本，旧记录缺少新字段时回退到原文。

**验收标准：**

- [ ] 手动加载技能后，实时历史与重新加载的模型历史一致，界面仍展示用户输入的命令。
- [ ] 技能内容更新或删除不会改变已有会话的历史；旧版记录和普通文本仍可回放。
- [ ] 覆盖技能加载失败、附加上下文及图片的用例，避免重复拼接上下文。

## 三、下一阶段的架构治理

### 1. 先让扩展停用可以等待

`packages/vscode-extension/src/extension.ts` 的 `deactivate()` 当前不返回异步任务。`packages/vscode-extension/src/extension-coordinator.ts` 的 `dispose()` 对部分异步清理使用 `void`；`packages/runtime/src/storage/manager.ts` 的 `dispose()` 委托实例服务关闭，不等同于等待全部会话写入。

建议提供幂等的 `shutdown()`，由 `deactivate()` 返回其 Promise。顺序为：停止接收请求 → 取消活动任务并解除交互等待 → 等待运行收尾与存储队列 → 关闭浏览器、MCP、驱动及 HTTP 服务 → 释放宿主资源。设置总超时并记录未完成项。验收时覆盖写入中重载、审批中停用、重复关闭和外部进程无响应。

### 2. 在 Runtime 包内建立依赖方向

`packages/runtime/src/index.ts` 同时导出应用服务、会话内部对象、底层工具函数和驱动常量。统一入口阻止了深路径引用，但还没有把宿主与内部实现充分隔离。

建议先在包内区分以下职责，不要求立即移动目录或创建新包：

| 边界 | 对外提供 | 不应知道 |
|---|---|---|
| 公共接口 | 创建会话、提交、取消、订阅事件、关闭 | 具体面板和驱动安装细节 |
| 应用编排 | 会话生命周期、单轮执行、执行准入 | 浏览器进程和文件布局 |
| 领域服务 | 权限、模型配置、能力解析 | VS Code API 与 Webview 组件 |
| 端口与适配器 | 对接宿主、存储、Browser、Computer、MCP、Speech | 其他适配器的内部状态 |

优先在 `packages/runtime/test/architecture.test.mjs` 中固定新增依赖规则。只有出现独立复用、独立发布或明确的依赖隔离收益时，再考虑提取重型能力包。

### 3. 分开执行状态和界面连接状态

`packages/runtime/src/session/runtime/session-runtime.ts` 的 `SessionRuntime` 同时持有 `session`、`toolkit`、`busy`、`abortController` 和 `panel`、`webviewReady`、`pendingContexts`。`SessionPanelPort` 已隔离 VS Code 类型，但运行层仍按面板组织会话。

建议先明确：会话持有历史和权限，单次执行持有取消信号与异步任务，界面连接持有面板和待投递消息。当前产品可继续采用“关面板即取消”的策略，但应由显式策略决定，而不是让会话必须依赖面板存在。CLI、后台任务或多客户端有实际需求时，再拆分具体对象。

### 4. 保留现有存储机制，明确适用范围

JSONL 追加、附件分离、索引重建、原子文件替换和写入队列适合当前规模。客户端采用服务器先写、成功后更新本地缓存的顺序；会话追加用字节偏移和失败对账，索引用 ETag 条件写入。暂不建议迁移数据库或拆分微服务。

依据 `docs/spec/storage-modes.md` 第 12 节，当前单令牌模型依赖可信设备，共享配置包含 API Key 与 SIWC 凭据。机器命名空间是数据组织约定，不是强身份隔离。跨机部署应使用 HTTPS 或可信专网。若要支持多用户或公网部署，先明确用户与设备身份、工作区授权、凭据独立管理和审计边界，不能仅扩展同步接口。

## 四、建议实施顺序

| 阶段 | 工作 | 完成标志 |
|---|---|---|
| 1. 行为修复 | 依次处理 P1-01、P1-02、P1-03 | 三个模拟场景成为可重复运行的回归测试，修复前失败、修复后通过 |
| 2. 可靠关闭 | 统一异步停用与超时策略 | 重载时可等待收尾，未完成事项可追踪 |
| 3. 接口治理 | 收窄 Runtime 导出，补内部依赖测试 | 新增工具不改推理循环，宿主不必了解驱动内部细节 |
| 4. 按需求演进 | 分离视图连接，评估独立能力包或新宿主 | 有真实复用场景、可验证收益和迁移测试再实施 |

不建议为了未来可能的需求引入重型 Agent 编排框架、全局事件总线或分布式调度。是否需要改变架构，优先看更换模型协议、新增工具或重做界面时，改动能否限制在对应模块内。

## 五、验证范围与复查方式

审核环境：Windows，Node.js `v26.15.1`。以下为本轮审核实际结果，不代表全量测试或发布验收。

| 项目 | 结果 |
|---|---|
| Core、Runtime、工程根目录 TypeScript 检查 | 通过 |
| Runtime 与 Protocol 架构约束测试 | 8/8 通过 |
| Agent 循环、权限、工具能力、消息路由、记录器、会话管理、执行与一致性定向测试 | 63/63 通过 |
| 额外内存模拟 | 观察到第二节三项差异，未计入 71 项自动化测试 |

在工程根目录复查同一组自动化检查：

```shell
pnpm run typecheck
pnpm run test:architecture
node --import ./scripts/ts-test-loader.mjs --test packages/runtime/test/turn-recorder.test.mjs packages/runtime/test/message-router.test.mjs packages/runtime/test/prompt-runner.test.mjs packages/runtime/test/session-manager.test.mjs packages/runtime/test/session-consistency.test.mjs packages/runtime/test/toolkit.test.mjs packages/runtime/test/permission-service.test.mjs packages/core/test/loop.test.mjs
```

本次未执行全量测试、发布构建、真实模型调用、真实客户端断网或 VS Code 端到端重载测试。第二节的模拟尚未写入测试套件，以上命令不包含它们。
