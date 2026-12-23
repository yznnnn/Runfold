# 本地实验环境 code-server 启动/CLI 包装脚本
# 注意：code-server 会向用户目录写入运行日志/heartbeat，在受限沙箱中运行时需放开沙箱。
# 用法：
#   pwsh scripts/code-server.ps1                               # 启动本地 code-server（默认 127.0.0.1:8080）
#   $env:CODE_SERVER_PORT = 9080; pwsh scripts/code-server.ps1 # 指定端口
#   pwsh scripts/code-server.ps1 --install-extension x.vsix    # 向实验环境安装扩展
#   pwsh scripts/code-server.ps1 --list-extensions             # 查看已安装扩展
#   pwsh scripts/code-server.ps1 --version

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$csRoot = Join-Path $root "tools\code-server\code-server-4.151.0-windows-amd64"
$node = Join-Path $csRoot "lib\node.exe"
$entry = Join-Path $csRoot "out\node\entry.js"
$dataDir = Join-Path $root "tools\code-server\data"
$userData = Join-Path $dataDir "user-data"
$extDir = Join-Path $dataDir "extensions"
$config = Join-Path $dataDir "config.yaml"

if (-not (Test-Path $entry)) {
    throw "未找到 code-server 运行时：$entry。请先在 tools/code-server 下准备实验环境。"
}

New-Item -ItemType Directory -Force -Path $userData, $extDir | Out-Null
if (-not (Test-Path $config)) {
    Set-Content -Path $config -Value @("# 由 scripts/code-server.ps1 管理的本地实验配置", "auth: none") -Encoding utf8
}

$paths = @("--config", $config, "--user-data-dir", $userData, "--extensions-dir", $extDir)

if ($args.Count -eq 0) {
    $port = if ($env:CODE_SERVER_PORT) { $env:CODE_SERVER_PORT } else { "8080" }
    $args = @(
        "--bind-addr", "127.0.0.1:$port",
        "--auth", "none",
        "--disable-telemetry",
        "--disable-update-check",
        "--disable-workspace-trust",
        $root
    )
}

& $node $entry @paths @args
exit $LASTEXITCODE
