# 本地实验环境使用说明（code-server）

本文记录如何搭建、启动本地 code-server 实验环境，以及需要注意的问题（包含 Windows 下 Explorer 加载异常的排查记录）。

## 目录约定

```text
dev-env/
  code-server/
    code-server-4.151.0-windows-amd64/   # 运行时（已 gitignore）
    data/
      config.yaml                        # 本地实验配置（auth: none）
      user-data/                         # VS Code / code-server 用户数据、coder.json、扩展数据目录
      extensions/                        # 本地安装的扩展
  workspace/                             # code-server 打开的示例工作区（Agent 操作目录）
    hello.txt
```

- `dev-env/code-server/` 体积较大且属于本机运行时数据，**不纳入 Git**。
- `dev-env/workspace/` 是 code-server 打开的工作区，Agent 的文件工具只能访问这个目录内的相对路径。
- 默认情况下 Agent 不会碰到项目源码；实验产生的文件都落在 `dev-env/workspace/`。

## 前置条件

- Node.js 24
- PowerShell 7（`pwsh`）
- code-server **4.151.0** 独立包（Windows amd64）

如果 `dev-env/code-server/` 为空，需要先准备运行时：

1. 下载 code-server 4.151.0 的 `code-server-4.151.0-windows-amd64.tar.gz`（GitHub Releases 或镜像）。
2. 解压到 `dev-env/code-server/`，确认以下文件存在：

```text
dev-env/code-server/code-server-4.151.0-windows-amd64/lib/node.exe
dev-env/code-server/code-server-4.151.0-windows-amd64/out/node/entry.js
```

## 首次启动

在项目根目录执行：

```powershell
pnpm install
pnpm run build
pnpm run package
pnpm run install:ext
pwsh scripts/code-server.ps1
```

然后打开 https://127.0.0.1:8080/ （或局域网 https://<本机IP>:8080/），使用 `dev-env/code-server/data/config.yaml` 中的密码登录，在左侧 Activity Bar 点击 **Runfold** 图标打开 Agent 面板。

- 默认监听 `0.0.0.0:8080` 面向局域网开放，首次生成配置时自动启用密码认证；`data/tls/` 下存在 `cert.pem`/`key.pem` 时自动启用 HTTPS，缺失时会尝试用 `openssl` 生成包含本机 IP SAN 的自签名证书（浏览器首次访问需在警告页继续访问，或把证书加入受信任根证书；只有 HTTPS 或 localhost 下浏览器才允许使用麦克风等安全上下文 API）。
- HTTPS 由 `scripts/https-proxy.mjs` 在对外端口终结 TLS，再把 HTTP/WebSocket 转发给仅监听 `127.0.0.1` 内部端口（默认对外端口 +10000）的 code-server，用于规避 code-server 4.151 在 Windows 下内置 TLS 代理导致扩展宿主 `write ENOTSUP` 无法启动的问题。
- 浏览器所在电脑首次访问时需信任自签名证书（否则 Webview 的 Service Worker 会报 SSL 错误，插件页面本身也会打不开）：代理会在 code-server 登录页/主页面右下角注入不受 Webview 影响的证书横幅，并自动探测证书是否已受信任（通过注册探测用 Service Worker 是否因 SSL 错误失败判断）——未信任时显示、安装证书并重启浏览器后自动隐藏；也可直接打开 `${scheme}://<IP>:8080/__runfold/setup` 或 `${scheme}://<IP>:8080/__runfold/cert.cer` 下载 `runfold-dev-cert.cer`；安装完成后也可在 Runfold「设置 → 模型 → 局域网 HTTPS 证书」中重新下载。Windows 双击证书安装到「受信任的根证书颁发机构」，macOS 在钥匙串中设为始终信任，随后重启浏览器。
- 从其他设备访问时需确保 Windows 防火墙放行 8080 端口入站；可将 `$env:CODE_SERVER_NODE` 指向已有放行规则的系统 `node.exe`，或在管理员终端执行：
  `New-NetFirewallRule -DisplayName "Runfold code-server LAN" -Direction Inbound -Protocol TCP -LocalPort 8080 -RemoteAddress LocalSubnet -Action Allow`
- 仅需本机访问时设置 `$env:CODE_SERVER_HOST = "127.0.0.1"` 后重启脚本。

如果运行时、依赖和扩展已经就绪，之后只需要：

```powershell
pwsh scripts/code-server.ps1
```

### 换端口

```powershell
$env:CODE_SERVER_PORT = "9080"
pwsh scripts/code-server.ps1
```

### 停止服务

在启动 code-server 的终端中按 `Ctrl+C`。

> code-server 运行时还会向用户目录写入日志和 heartbeat（如 `%LOCALAPPDATA%\code-server`、`~/.vscode-oss-shared`）。如果在受限沙箱里启动，需要放开这些路径的写权限，否则会出现日志写入失败或存储降级提示。

## 常用命令

```powershell
# 构建与打包
pnpm run typecheck     # TypeScript 类型检查
pnpm run build         # 构建扩展与 Webview
pnpm run package       # 构建并生成 dist/runfold-<version>.vsix
pnpm run install:ext   # 安装 VSIX 到 dev-env/code-server/data/extensions
pnpm run version:patch # 提升扩展版本号（patch / minor / major），同步 CHANGELOG

# 通过包装脚本调用 code-server CLI
pwsh scripts/code-server.ps1 --version
pwsh scripts/code-server.ps1 --list-extensions --show-versions
pwsh scripts/code-server.ps1 --install-extension .\dist\runfold-<version>.vsix --force
```

### 开发扩展后的更新流程

1. 修改 `packages/` 下代码
2. 执行 `pnpm run package && pnpm run install:ext`
3. 重启 `pwsh scripts/code-server.ps1`，或在浏览器里刷新窗口
4. 验证 `pwsh scripts/code-server.ps1 --list-extensions --show-versions` 里有 `runfold.runfold`

## 模型配置

- 默认是 **Mock 模型**：无需 API Key，发送任意消息会离线演示
  `read_file -> write_file -> edit_file -> run_command`，其中后三步需要点击“允许”审批。
- 使用真实模型：点击左侧 Runfold 会话视图标题栏的齿轮图标打开设置抽屉，在「模型」页选择来源预设并填写 Base URL、模型名与 API Key。
  - DeepSeek 示例：Base URL `https://api.deepseek.com/v1`，模型 `deepseek-flash`
  - 模型配置、API Key 与会话历史统一保存在扩展数据目录
    `dev-env/code-server/data/user-data/User/globalStorage/runfold.runfold/`
    下的 `settings.json`、`credentials.json`、`mcp.json`、`skills.json` 与 `sessions/`，不写入源码或项目配置；其中 `credentials.json` 为明文，备份或共享数据目录时注意保护
- 联网搜索：设置抽屉「能力」页 → 「MCP」子 Tab 中的内置 `websearch` MCP 服务默认启用，无需 API Key，按中文 360 → Bing HTML → Bing RSS、非中文 Bing HTML → Bing RSS 回退；
  启用时模型直接使用 `mcp__websearch__search`，内置 `web_search` 自动隐藏，`web_fetch` 保留用于抓取搜索结果中的链接。设置抽屉「模型」页的 DeepSeek Search API 仅在禁用内置 `websearch` 时作为内置搜索工具使用；搜索 API Key 留空时复用模型 API Key。
- 能力管理：设置抽屉「能力」页按「工具」「技能」「MCP」三个子 Tab 分组——「工具」管理浏览器控制开关，并按核心、联网、浏览器、技能、MCP 分组列出全部工具清单（含启用状态与未启用原因），「技能」查看/启停 Skill（内置 `windows-shell`、用户技能与项目级 `.claude/skills` 等目录），「MCP」启停 MCP 服务器并编辑自定义 stdio MCP 配置（JSON）。输入框输入 `/windows-shell` 可手动加载技能。`websearch` 代理可通过 `mcp.json` 的 `servers.websearch.env.SEARCH_PROXY_URL` 配置。详细设计见 [mcp-and-skills.md](mcp-and-skills.md)。
- 评测与测试：`pnpm run test:websearch` 运行搜索解析离线 fixture 测试；`pnpm run eval:windows-skill` 运行 Windows Skill 对比评测并更新 `docs/windows-skill-eval.md`。
- 如果清空了 `dev-env/code-server/data/`，扩展、模型配置、API Key 与会话历史都会丢失，需要重新安装扩展并重新填写。

## Windows 下 Explorer 加载问题记录

### 现象

code-server 4.151.0 的 Windows 独立包启动后，出现以下异常：

- Explorer 显示的根目录变成 `\Users\...`（缺少盘符）
- 标题栏显示 `\Users\<user>\project\...`
- 弹窗报错：

```text
Unable to open 'code-server-agent'
Unable to resolve resource C:%5CUsers%5C<user>%5Cproject%5Ccode-server-agent
```

### 根因

code-server 的服务端路由（`out/node/routes/vscode.js`）会把命令行传入的文件夹路径直接放进重定向 URL：

```text
/?folder=C%3A%5CUsers%5C<user>%5Cproject%5Ccode-server-agent
```

浏览器端 workbench 解析 `folder` 查询参数时：

- 只有以 `/` 开头的值才会被当作远程路径，构造 `vscode-remote://<authority><path>`；
- 其余值走 `URI.parse(value)`。

Windows 路径 `C:\Users\...` 不以 `/` 开头，`URI.parse` 会把 `C:` 误判为 URI scheme，剩下的 `\Users\...` 变成路径，于是资源无法解析。

### 规避方式（已内置于启动脚本）

[`scripts/code-server.ps1`](../scripts/code-server.ps1) 在 Windows 下做了兼容：

1. 不把工作区路径作为位置参数传给 code-server；
2. 把 `/C:/Users/.../dev-env/workspace` 这种带前导 `/`、正斜杠的路径写入
   `dev-env/code-server/data/user-data/coder.json` 的 `query.folder`；
3. 服务端据此重定向为 `./?folder=/C%3A/Users/.../dev-env/workspace`，浏览器端正确构造远程 URI。

### 如何确认生效

```powershell
curl.exe -sSI http://127.0.0.1:8080/ | Select-String -Pattern 'HTTP/|location:'
```

期望看到类似：

```text
HTTP/1.1 302 Found
Location: ./?folder=/C%3A/Users/<user>/project/code-server-agent/dev-env/workspace
```

再检查：

```powershell
Get-Content dev-env\code-server\data\user-data\coder.json
```

应包含：

```json
{
  "query": {
    "folder": "/C:/Users/<user>/project/code-server-agent/dev-env/workspace"
  }
}
```

### 如果仍出现加载异常

1. 使用干净的根地址 http://127.0.0.1:8080/ ，不要复用地址栏里带旧 `?folder=C%3A%5C...` 参数的页面。
2. 检查 `dev-env/code-server/data/user-data/coder.json` 是否存在、`folder` 是否为 `/C:/...` 形式。
3. 重新执行 `pwsh scripts/code-server.ps1`（脚本会重写 `coder.json`）。
4. 确认 `dev-env/workspace` 目录存在（脚本会自动创建）。
5. 启动日志中应出现 `Using user-data-dir ...\dev-env\code-server\data\user-data` 与 `Using config file ...`。
6. 如果更换了 code-server 版本，需要同步修改脚本里的 `$csRoot` 目录名。

## 注意事项

- **局域网开放范围**：启动脚本默认监听 `0.0.0.0` 并使用密码认证 + HTTPS（密码保存在 `dev-env/code-server/data/config.yaml`），仅适合在可信局域网内做测试，不要通过端口转发或路由器映射暴露到公网；需要恢复仅本机使用时设置 `$env:CODE_SERVER_HOST = "127.0.0.1"`。
- **权限边界**：`write_file`、`edit_file`、`run_command` 需要审批；`run_command` 以运行 code-server 的用户权限执行，不要用它跑来源不明的命令。
- **路径限制**：Agent 工具只允许访问工作区内的相对路径，`..` 或绝对路径会被拒绝。
- **重置环境**：
  - 只清理实验文件：删除 `dev-env/workspace/` 下自己创建的文件，保留 `hello.txt`。
  - 重置整个 code-server 状态：停止服务后删除 `dev-env/code-server/data/`，重新启动并重新执行 `pnpm run install:ext` 和模型设置（API Key 也会被清除）。
- **端口冲突**：8080 被占用时用 `$env:CODE_SERVER_PORT` 换端口。
- **扩展未出现**：确认 `--list-extensions` 中包含 `runfold.runfold`，必要时重新 `pnpm run install:ext` 并重启服务。
- **日志噪声**：日志中可能看到 `File not found: ...\vsda\rust\web\vsda_bg.wasm`、`vsda.js` 等信息，当前 Windows 独立包中会出现，但不影响服务和 Agent 使用。
- **不要提交运行时**：`dev-env/code-server/` 已被 `.gitignore` 忽略，不要把其中的数据、API Key 或扩展目录提交到版本库。
