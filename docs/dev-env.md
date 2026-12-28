# 本地测试环境（Windows / Linux Docker）

项目维护两个独立的 code-server 测试环境，均不指定工作区（启动时带 `--ignore-last-opened`，默认打开空窗口），并对局域网开放、使用统一密码 `123`：

| 环境 | 启动方式 | 访问地址 | 密码 |
| --- | --- | --- | --- |
| Windows（本机） | `node dev/windows/code-server.mjs` | `https://<本机IP>:41880/` | `123` |
| Linux（Docker / Ubuntu 26.04） | `docker build` + `docker run` | `http://<本机IP>:41881/` | `123` |

两个环境的 code-server 会话 Cookie 分别使用 `runfold-win` / `runfold-linux` 后缀，可在同一浏览器中同时登录而不会互相覆盖。

## 目录约定

```text
dev/
  .dockerignore                          # Linux 镜像构建上下文忽略规则（仅保留 entrypoint.sh）
  windows/
    code-server.mjs                      # Windows 启动 / CLI 包装脚本
    https-proxy.mjs                      # HTTPS 反向代理
    install-extension.mjs                # 把 VSIX 安装到 Windows 测试环境
    runtime/                             # gitignore：code-server-4.151.0-windows-amd64
    data/                                # gitignore：测试环境配置、用户数据、扩展与 TLS
      config.yaml                        # 测试环境配置（密码 123）
      user-data/                         # 用户数据、扩展数据、会话
      extensions/                        # 已安装扩展
      tls/                               # HTTPS 自签名证书
  linux/
    Dockerfile                           # Linux 测试环境镜像
    entrypoint.sh                        # 自动安装扩展并启动 code-server
  scratch/                               # gitignore：本地临时调试产物
```

- `dev/windows/runtime/`、`dev/windows/data/` 与 `dev/scratch/` 已加入 `.gitignore`，不随仓库分发；脚本与 Dockerfile 纳入版本控制。
- 测试环境不绑定工作区，Agent 的文件工具需在界面中自行打开目录后使用。

## Windows 测试环境

### 前置条件

- Node.js（本机直接运行启动脚本使用；code-server 本身使用自带的 Node 24）
- code-server **4.151.0** Windows amd64 独立包，解压到：

```text
dev/windows/runtime/code-server-4.151.0-windows-amd64/lib/node.exe
dev/windows/runtime/code-server-4.151.0-windows-amd64/out/node/entry.js
```

- 生成自签名证书需要 `openssl`（脚本会自动探测 PATH 与 Git 自带 openssl，也可用 `OPENSSL_PATH` 指定）

### 启动与停止

```powershell
node dev/windows/code-server.mjs
```

- 对外监听 `0.0.0.0:41880`（可用 `CODE_SERVER_PORT` / `CODE_SERVER_HOST` 覆盖）。
- 内部 code-server 仅监听 `127.0.0.1:51880`（对外端口 +10000，可用 `CODE_SERVER_INTERNAL_PORT` 覆盖），HTTPS 由 `dev/windows/https-proxy.mjs` 终结，用于规避 code-server 4.151 在 Windows 下启用 TLS 时扩展宿主 `write ENOTSUP` 无法启动的问题。
- 配置由脚本写入 `dev/windows/data/config.yaml`（`auth: password`，密码 `123`）。
- 浏览器打开 `https://127.0.0.1:41880/` 或 `https://<本机IP>:41880/`，输入密码 `123` 登录。
- 按 `Ctrl+C` 停止，脚本会结束 code-server 与代理进程树。

### HTTPS 证书

- 证书位于 `dev/windows/data/tls/cert.pem` / `key.pem`；缺失、过期或未覆盖任何当前局域网 IPv4 时，脚本会用 `openssl` 重新生成包含 `localhost`、`127.0.0.1` 与本机 IP SAN 的自签名证书。
- 浏览器首次访问需信任证书：访问 `https://<本机IP>:41880/__runfold/setup` 下载 `runfold-dev-cert.cer`，安装到「受信任的根证书颁发机构」后重启浏览器；也可在 Runfold「设置 → 模型 → 局域网 HTTPS 证书」中下载。
- 只有 HTTPS 或 localhost 下浏览器才允许使用麦克风等安全上下文 API；Webview 的 Service Worker 也要求证书受信任。

### 安装扩展与 CLI

```powershell
# 构建并安装当前版本扩展
pnpm run package
pnpm run install:ext

# 直接调用 code-server CLI
node dev/windows/code-server.mjs --version
node dev/windows/code-server.mjs --list-extensions --show-versions
node dev/windows/code-server.mjs --install-extension .\release\runfold-<version>.vsix --force
```

`pnpm run install:ext` 内部调用 `node dev/windows/code-server.mjs --install-extension ... --force`，安装完成后重启脚本或刷新浏览器窗口生效。

### 局域网访问

- 防火墙需放行 41880 端口；管理员终端执行：

```powershell
New-NetFirewallRule -DisplayName "Runfold Windows test env 41880" -Direction Inbound -Protocol TCP -LocalPort 41880 -RemoteAddress LocalSubnet -Action Allow
```

### 数据与重置

- 模型配置、API Key、MCP/技能配置、浏览器与语音设置统一保存在
  `dev/windows/data/user-data/User/globalStorage/runfold.runfold/`
  下的单个 `settings.json`（含明文凭据）中，同目录还有 `skills/`、`resources/` 与 `sessions/`，不写入源码。
- 仅重置扩展数据：停止服务后删除上述 `runfold.runfold/` 目录。
- 完全重置 Windows 环境：停止服务后删除 `dev/windows/data/`，重新启动并执行 `pnpm run install:ext`、重新填写模型设置。

## Linux 测试环境（Docker / Ubuntu 26.04）

### 构建镜像

在项目根目录执行：

```powershell
docker build -f dev/linux/Dockerfile -t runfold-ubuntu26 dev
```

镜像内容：Ubuntu 26.04 + code-server 4.151.0 + 用户 `coder`（uid 1001），内置配置 `bind-addr: 0.0.0.0:8080`、`auth: password`、密码 `123`，不包含工作区。

### 启动容器

PowerShell：

```powershell
docker run -d --name runfold-ubuntu26 -p 41881:8080 -v "${PWD}\release:/mnt/release:ro" runfold-ubuntu26
```

bash：

```bash
docker run -d --name runfold-ubuntu26 -p 41881:8080 -v "$(pwd)/release:/mnt/release:ro" runfold-ubuntu26
```

- 容器内 code-server 监听 `0.0.0.0:8080`，映射到本机 `0.0.0.0:41881`，局域网可访问。
- 浏览器打开 `http://127.0.0.1:41881/` 或 `http://<本机IP>:41881/`，输入密码 `123` 登录。
- 挂载 `release` 到 `/mnt/release` 后，`entrypoint.sh` 会在启动时检查最新的 `runfold-*.vsix`：若与已安装版本不同则自动安装，版本一致则跳过。
- Linux 环境使用 HTTP；`http://localhost` / `http://127.0.0.1` 仍属于安全上下文，局域网 IP 下的麦克风等能力需要额外 HTTPS 代理。
- 如果局域网设备无法访问，检查 Windows Defender 防火墙与 Docker Desktop 的端口发布规则是否放行 TCP 41881。

### 更新扩展

```powershell
pnpm run package
docker restart runfold-ubuntu26
```

`entrypoint.sh` 检测到新版本 VSIX 后会自动安装。未挂载 `release` 时可手动安装：

```powershell
docker cp .\release\runfold-<version>.vsix runfold-ubuntu26:/tmp/runfold.vsix
docker exec -u coder runfold-ubuntu26 code-server --install-extension /tmp/runfold.vsix --force
docker restart runfold-ubuntu26
```

### 常用命令

```powershell
docker logs -f runfold-ubuntu26              # 查看日志
docker exec -u coder runfold-ubuntu26 code-server --list-extensions --show-versions
docker restart runfold-ubuntu26              # 重启（保留容器内数据）
docker stop runfold-ubuntu26                 # 停止
docker rm -f runfold-ubuntu26                # 删除容器（清除容器内配置、会话与扩展）
```

- 容器内扩展数据位于 `/home/coder/.local/share/code-server/User/globalStorage/runfold.runfold/`，`settings.json` 中的 `secrets` 域为明文凭据。
- 重新构建镜像后需删除旧容器并按上面的 `docker run` 重新创建。

## 注意事项

- **局域网开放范围**：两个环境默认监听 `0.0.0.0` 并使用密码认证，仅适合在可信局域网内做测试，不要通过端口转发或路由器映射暴露到公网；Windows 需要恢复仅本机访问时设置 `$env:CODE_SERVER_HOST = "127.0.0.1"`。
- **权限边界**：`write_file`、`edit_file`、`run_command` 需要审批；`run_command` 以运行 code-server 的用户权限执行（Windows 为本机用户，Linux 容器内为 `coder`）。
- **工作区与路径限制**：测试环境不指定工作区，需要先在 code-server 中打开目录；Agent 工具只允许访问工作区内的相对路径。
- **端口冲突**：Windows 用 `$env:CODE_SERVER_PORT` 覆盖对外端口；Linux 调整 `docker run -p <本机端口>:8080`。
- **日志噪声**：日志中可能看到 `File not found: ...\vsda\rust\web\vsda_bg.wasm`、`vsda.js` 等信息，当前 Windows 独立包中会出现，但不影响服务和 Agent 使用。
- **不要提交运行时**：`dev/windows/runtime/`、`dev/windows/data/` 与 `dev/scratch/` 已被 `.gitignore` 忽略，不要把其中的数据、API Key 或扩展目录提交到版本库。
