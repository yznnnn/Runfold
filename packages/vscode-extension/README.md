# Runfold

面向 VS Code 与 code-server 的编程 Agent Harness：自研极简 TypeScript Agent Core + React Webview，默认离线 Mock 模型开箱可用。

## 功能概览

- **Agent 循环**：单循环 `模型 → 工具调用 → 工具结果 → 继续`，写文件与执行命令前弹出审批卡片
- **工具集**：`read_file`、`write_file`、`edit_file`、`run_command`，以及联网搜索 `web_search`、`web_fetch`
- **模型可选**：内置 Mock 模型；支持 OpenAI 兼容接口、OpenAI Responses（ChatGPT 订阅 OAuth）、Anthropic Messages，预置 DeepSeek、MiniMax、Anthropic、OpenAI 兼容、ChatGPT 订阅等预设
- **多模态**：支持上传图片（单条消息最多 4 张），图片编号在输入区、消息气泡与模型上下文之间保持一致
- **浏览器控制**：内置 Playwright 无头浏览器，画面投射到独立 Webview 标签页，可让 Agent 自动浏览网页
- **技能与 MCP**：内置 `windows-shell` 等技能，支持 `/技能名` 手动加载；支持启停 MCP 服务器与自定义 stdio MCP 配置
- **会话管理**：每个会话为独立编辑器标签页，支持历史列表、重命名、删除、自动标题生成与 JSONL 持久化
- **富文本渲染**：Markdown / GFM 表格 / KaTeX 公式 / 代码高亮与行号，支持导出离线 HTML

## 环境要求

- code-server 4.151.0 及以上，或 VS Code 1.150.0 及以上
- 浏览器控制功能需要系统已安装 Edge 或 Chrome

## 安装

以 `.vsix` 文件分发，从 [Releases](https://github.com/yznnnn/Runfold/releases) 下载后安装：

```powershell
# VS Code
code --install-extension runfold-<version>.vsix

# code-server
code-server --install-extension runfold-<version>.vsix
```

也可以在仓库根目录执行 `pnpm run package` 自行构建，或 `pnpm run install:ext` 安装到本地实验环境。

安装后在 Activity Bar 点击 **Runfold** 图标打开面板，标题栏齿轮打开设置抽屉。

## 使用

- **Mock 模式（默认）**：无需 API Key，发送任意消息即可离线演示完整的工具调用链路
- **真实模型**：设置抽屉「模型」页选择厂商预设并填写 Base URL、模型名与 API Key；ChatGPT 订阅（SIWC）走浏览器 OAuth 授权
- **能力管理**：设置抽屉「能力」页按「工具」「技能」「MCP」三个子 Tab 管理浏览器控制、工具清单、技能与 MCP 服务器
- **上下文引用**：通过资源管理器右键或编辑器选区右键将文件/选中行加入对话，或在输入框输入文件名引用

配置、凭据与会话历史保存在扩展专属数据目录（`globalStorageUri`）下，其中凭据为明文存储，仅适用于可信的本地环境。

## 已知限制

- 当前为早期版本，接口、存储格式与能力范围可能随版本变化
- 仅面向本地 code-server / VS Code 环境验证，未发布到任何扩展市场
- 浏览器画面采用 CDP 帧投射，持续动画页面（如视频、信息流网站）的清晰度与延迟存在权衡

## 许可证

MIT
