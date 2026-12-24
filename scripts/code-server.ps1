# 本地实验环境 code-server 启动/CLI 包装脚本
# 注意：code-server 会向用户目录写入运行日志/heartbeat，在受限沙箱中运行时需放开沙箱。
# 用法：
#   pwsh scripts/code-server.ps1                               # 启动本地 code-server（默认 127.0.0.1:8080）
#   $env:CODE_SERVER_PORT = 9080; pwsh scripts/code-server.ps1 # 指定端口
#   pwsh scripts/code-server.ps1 --install-extension x.vsix    # 向实验环境安装扩展
#   pwsh scripts/code-server.ps1 --list-extensions             # 查看已安装扩展
#   pwsh scripts/code-server.ps1 --version
#
# 目录约定：
#   dev-env/code-server/   运行时与数据（已 gitignore）
#   dev-env/workspace/     code-server 打开的示例工作区（Agent 操作目录）

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$csRoot = Join-Path $root "dev-env\code-server\code-server-4.151.0-windows-amd64"
$node = Join-Path $csRoot "lib\node.exe"
$entry = Join-Path $csRoot "out\node\entry.js"
$dataDir = Join-Path $root "dev-env\code-server\data"
$userData = Join-Path $dataDir "user-data"
$extDir = Join-Path $dataDir "extensions"
$config = Join-Path $dataDir "config.yaml"
$workspace = Join-Path $root "dev-env\workspace"

if (-not (Test-Path $entry)) {
    throw "未找到 code-server 运行时：$entry。请先在 dev-env/code-server 下准备实验环境。"
}

New-Item -ItemType Directory -Force -Path $userData, $extDir, $workspace | Out-Null
if (-not (Test-Path $config)) {
    Set-Content -Path $config -Value @("# 由 scripts/code-server.ps1 管理的本地实验配置", "auth: none") -Encoding utf8
}

$paths = @("--config", $config, "--user-data-dir", $userData, "--extensions-dir", $extDir)

if ($args.Count -eq 0) {
    $port = if ($env:CODE_SERVER_PORT) { $env:CODE_SERVER_PORT } else { "8080" }
    # 回写实际端口，供扩展宿主在系统提示词中提示 Agent 避开该端口
    $env:CODE_SERVER_PORT = $port
    $startArgs = @(
        "--bind-addr", "127.0.0.1:$port",
        "--auth", "none",
        "--disable-telemetry",
        "--disable-update-check",
        "--disable-workspace-trust"
    )
    if ($env:OS -eq "Windows_NT") {
        # code-server 4.151 在 Windows 下会把 CLI 文件夹路径（C:\...）原样放进 ?folder=，
        # 浏览器端 URI.parse 会把 C: 误判为 scheme，导致 Explorer 报 Unable to resolve resource。
        # 这里不传位置参数，改为把 /C:/... 形式的路径写入最近打开状态，让服务端重定向出可用的 folder 查询参数。
        $webFolder = "/" + ($workspace -replace '\\', '/')
        $coderJson = Join-Path $userData "coder.json"
        $settings = @{ query = @{ folder = $webFolder } } | ConvertTo-Json -Depth 5
        Set-Content -Path $coderJson -Value $settings -Encoding utf8NoBOM
    } else {
        $startArgs += $workspace
    }
    Write-Host "Open http://127.0.0.1:$port/ to use code-server."
    Write-Host "Workspace: $workspace"
    $args = $startArgs
}

& $node $entry @paths @args
exit $LASTEXITCODE
