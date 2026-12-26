# 更新日志

本扩展遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/) 与 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 约定。

## [Unreleased]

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
