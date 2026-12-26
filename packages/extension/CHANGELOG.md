# 更新日志

本扩展遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/) 与 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 约定。

## [Unreleased]

## [0.2.0] - 2026-12-26

### 新增

- 模型设置支持多来源管理：以卡片列表展示已保存来源，支持点击卡片切换当前来源、添加/编辑弹窗（含自定义名称）、两步确认删除；每个来源独立保存 API Key 与模型能力
- 联网搜索设置为全局配置，与模型来源解耦
- MiniMax 预设新增 `DeepSeek-Flash`（DeepSeek V4.1 Flash）
- 打开设置界面与保存来源时按各来源 API Key 自动拉取 DeepSeek / MiniMax 上游模型列表并全部展示
- 各厂商官方矢量标识：来源卡片、添加/编辑弹窗的 Provider 选择框与输入区当前模型位置展示对应厂商图标
- 「添加来源」按钮移动到模型来源标题行右侧，收敛为图标按钮
- ChatGPT 订阅（SIWC）模型列表展示 `/v1/models` 返回的全部模型（当前约 13 个），并解析上下文窗口、视觉能力与推理档位等元数据
- 模型来源卡片展示剩余额度/余额摘要：MiniMax M Plan 订阅额度（5h / 周剩余百分比），DeepSeek / Moonshot / OpenRouter 账户余额；无查询接口的来源不展示
- 对话输入框右下角模型标签改为来源选择器：列表是已保存来源卡片的 1:1 投影（来源名称、模型、额度与当前标记），选中即切换当前来源
- 来源卡片新增「复制来源」操作：复用 Provider / Base URL / API Key 与模型，方便为同厂商添加另一个模型卡片
- 模型来源弹窗维护名称 / Provider / Base URL / 模型 / API Key（或 SIWC 登录），视觉与上下文窗口能力按模型元数据自动带出；来源卡片仅保留复制、编辑与删除
- 模型来源升级为「模型配置」：卡片/弹窗按模型能力动态展示全部常用可调参数（推理强度、温度、Top P、最大输出 tokens、回复详略、服务等级等），预填厂商推荐或最佳实践默认值，经统一归一化后随配置存储并注入各协议请求；卡片展示参数摘要；聊天框选择器只负责选择配置
- 设置中的模型配置列表不再展示「使用中」徽章与高亮边框，当前生效配置仅在对话输入框的选择器中标识
- 对话输入框当前模型左侧展示当前模型来源的剩余额度/余额（MiniMax M Plan 订阅额度、DeepSeek / Moonshot / OpenRouter 账户余额），切换来源或每轮运行结束后自动刷新；无查询接口的来源不展示
- 对话输入框模型选择器卡片与输入框当前模型区域展示模型配置的关键参数摘要（推理强度、温度、Top P、最大输出、详略等），与设置中的模型配置卡片保持一致
- 系统提示词从会话消息区移至「会话详情」弹窗展示，默认展开并可折叠，内容限高滚动
- 本地离线语音输入：输入框新增麦克风按钮与录音状态，录音经 WebAudio 重采样后交由宿主本地转写（sherpa-onnx WASM，模型按需下载并校验）并插入光标处，全程不经过厂商接口
- 设置页新增本地语音模型管理（状态、下载进度、目录选择与识别语言）以及局域网 HTTPS 证书下载与系统安装指引

### 变更

- 扩展标识、包 scope 与界面显示名统一更名为 Runfold：扩展 ID 改为 `runfold.runfold`，包 scope 改为 `@runfold/*`，命令与视图 ID 改为 `runfold.*`，打包产物改为 `runfold-<version>.vsix`；本地数据目录随之变为 `globalStorage/runfold.runfold/`
- 能力解析收拢为单一事实来源：各能力组统一解析启用状态、原因与工具状态，工具注册表、系统提示词与设置页工具清单共用同一份结果
- `ExtensionCoordinator` 回归组合根：模型来源管理、模型目录缓存、额度刷新、能力装配与 ChatGPT 订阅账号逻辑拆分到 `services/` 下独立服务
- `settings.json` 与 `credentials.json` 升级为 `schemaVersion: 2` 多来源结构，旧版单来源配置与凭据自动迁移

### 修复

- 联网搜索与网页抓取改为使用独立的搜索 API Key，不再回退复用当前模型的 API Key；未配置搜索 Key 时工具禁用并在设置页与工具清单说明原因
- 修复回复结束后立即发送下一条消息可能被静默丢弃的问题：终止事件在会话落盘完成且开放下一轮后才下发，忙碌时提交会收到明确提示
- 修复等待审批或工具执行中途取消后内存上下文残留未配对工具调用的问题：未完成步骤整体回滚，与重新打开会话后的模型历史保持一致
- `run_command` 支持随用户中止操作结束正在运行的命令进程，并返回 `cancelled` 标记
- 模型配置中的「最大输出 tokens」会同步到上下文预算预留，上下文裁剪与实际输出上限保持一致
- Webview 关键消息（提交、审批、回答、图片归一化、打开上下文与链接等）增加运行时校验，无效或类型不符的审批响应不会生效
- 修复受地区限制网络下 ChatGPT 订阅（SIWC）登录返回 `HTTP 403 unsupported_country_region_territory`：模型请求、OAuth 换票/刷新/ID token 校验与模型列表请求统一支持经代理转发，自动探测顺序为 VS Code `http.proxy` 设置 → `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` 环境变量 → Windows 系统代理

## [0.1.0] - 2026-12-26

首个本地发布版本（POC）。

### 新增

- 自研 TypeScript Agent Core：单循环 `模型 → 工具调用 → 工具结果 → 继续`，零第三方运行时依赖
- 工具集：`read_file`、`write_file`、`edit_file`、`run_command`，写操作与命令执行前需用户审批
- 模型接入：OpenAI 兼容接口、OpenAI Responses（ChatGPT 订阅 SIWC）、Anthropic Messages 协议与离线 Mock 模型，内置 DeepSeek、MiniMax、Anthropic、OpenAI 兼容、ChatGPT 订阅等厂商预设
- 多模态输入：图片上传、编号与灯箱预览，单条消息最多 4 张
- 联网搜索与网页抓取：内置 `websearch` MCP 服务，支持 `web_search`、`web_fetch` 工具
- 浏览器控制：内置 Playwright 无头浏览器会话与独立 Webview 面板，CDP 画面投射
- 技能系统：支持内置与工作区技能（含 `windows-shell`）、`/技能名` 手动加载与启停管理
- 会话管理：编辑器标签页布局、会话历史面板、自动标题生成、JSONL 持久化（schemaVersion 2）与回放
- Webview 界面：流式回复、步骤折叠、思考与工具卡片、审批卡片、Markdown/GFM/KaTeX 渲染、代码高亮与导出 HTML
- 全量本地持久化：配置、凭据、会话历史统一存放于 `globalStorageUri`

### 已知限制

- 仅面向本地 code-server / VS Code 环境验证，未发布到任何扩展市场
- 凭据以明文存储，仅适用于可信的本地环境
