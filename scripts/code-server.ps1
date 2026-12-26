# 本地实验环境 code-server 启动/CLI 包装脚本
# 注意：code-server 会向用户目录写入运行日志/heartbeat，在受限沙箱中运行时需放开沙箱。
# 用法：
#   pwsh scripts/code-server.ps1                               # 启动本地 code-server（默认 0.0.0.0:8080，局域网可访问）
#   $env:CODE_SERVER_PORT = 9080; pwsh scripts/code-server.ps1 # 指定端口
#   $env:CODE_SERVER_HOST = "127.0.0.1"; pwsh scripts/code-server.ps1 # 仅监听本机
#   $env:CODE_SERVER_NODE = "C:\path\to\node.exe"; pwsh scripts/code-server.ps1 # 指定 Node 可执行文件
#   pwsh scripts/code-server.ps1 --install-extension x.vsix    # 向实验环境安装扩展
#   pwsh scripts/code-server.ps1 --list-extensions             # 查看已安装扩展
#   pwsh scripts/code-server.ps1 --version
#
# 局域网访问说明：
# - 默认监听 0.0.0.0，首次生成配置时启用密码认证（密码保存在 data/config.yaml）；
# - 存在 data/tls/cert.pem 与 key.pem 时自动启用 HTTPS（缺失时尝试用 openssl 生成自签名证书，含当前本机 IP 的 SAN）；
#   浏览器访问 https://<本机IP>:8080/ 并信任/放行自签名证书后，麦克风等安全上下文 API 才可用；
# - Windows 防火墙需放行对应端口的入站连接（或将 $env:CODE_SERVER_NODE 指向已有放行规则的系统 node.exe）。
#
# 目录约定：
#   dev-env/code-server/   运行时与数据（已 gitignore）
#   dev-env/workspace/     code-server 打开的示例工作区（Agent 操作目录）

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$csRoot = Join-Path $root "dev-env\code-server\code-server-4.151.0-windows-amd64"
$node = if ($env:CODE_SERVER_NODE) { $env:CODE_SERVER_NODE } else { Join-Path $csRoot "lib\node.exe" }
$entry = Join-Path $csRoot "out\node\entry.js"
$dataDir = Join-Path $root "dev-env\code-server\data"
$userData = Join-Path $dataDir "user-data"
$extDir = Join-Path $dataDir "extensions"
$config = Join-Path $dataDir "config.yaml"
$workspace = Join-Path $root "dev-env\workspace"

if (-not (Test-Path $entry)) {
    throw "未找到 code-server 运行时：$entry。请先在 dev-env/code-server 下准备实验环境。"
}
if (-not (Test-Path $node)) {
    throw "未找到 Node 可执行文件：$node。"
}

New-Item -ItemType Directory -Force -Path $userData, $extDir, $workspace | Out-Null
if (-not (Test-Path $config)) {
    # 实验环境使用固定简单密码，方便局域网内快速测试
    $password = "password"
    $configContent = @(
        "# 由 scripts/code-server.ps1 管理的本地实验配置（局域网开放：密码认证 + HTTPS）",
        "auth: password",
        "password: $password"
    )
    Set-Content -Path $config -Value $configContent -Encoding utf8
    Write-Host "已生成登录密码：$password（保存在 $config）"
}

$paths = @("--config", $config, "--user-data-dir", $userData, "--extensions-dir", $extDir)

function Resolve-OpenSsl {
    $cmd = Get-Command openssl -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    $gitOpenSsl = "C:\Program Files\Git\usr\bin\openssl.exe"
    if (Test-Path $gitOpenSsl) {
        return $gitOpenSsl
    }
    return $null
}

function Ensure-DevTls {
    $tlsDir = Join-Path $dataDir "tls"
    $cert = Join-Path $tlsDir "cert.pem"
    $key = Join-Path $tlsDir "key.pem"
    if ((Test-Path $cert) -and (Test-Path $key)) {
        return @{ enabled = $true; cert = $cert; key = $key }
    }
    $openssl = Resolve-OpenSsl
    if (-not $openssl) {
        Write-Warning "未找到 openssl，无法生成 HTTPS 自签名证书；将以 HTTP 启动（局域网 IP 下浏览器不会开放麦克风）。"
        return @{ enabled = $false }
    }
    New-Item -ItemType Directory -Force -Path $tlsDir | Out-Null
    $ips = @()
    try {
        $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
            Select-Object -ExpandProperty IPAddress -Unique
    } catch {
        $ips = @()
    }
    $sanParts = @("DNS:localhost", "IP:127.0.0.1") + @($ips | ForEach-Object { "IP:$_" })
    $san = $sanParts -join ","
    & $openssl req -x509 -newkey rsa:2048 -nodes -keyout $key -out $cert -days 825 `
        -subj "/CN=runfold-dev" -addext "subjectAltName=$san" 2>$null
    if ((Test-Path $cert) -and (Test-Path $key)) {
        Write-Host "已生成 HTTPS 自签名证书：$cert（SAN: $san）"
        return @{ enabled = $true; cert = $cert; key = $key }
    }
    Write-Warning "HTTPS 自签名证书生成失败；将以 HTTP 启动。"
    return @{ enabled = $false }
}

$proxyMode = $false
if ($args.Count -eq 0) {
    $port = if ($env:CODE_SERVER_PORT) { $env:CODE_SERVER_PORT } else { "8080" }
    $hostAddr = if ($env:CODE_SERVER_HOST) { $env:CODE_SERVER_HOST } else { "0.0.0.0" }
    # 回写实际端口，供扩展宿主在系统提示词中提示 Agent 避开该端口
    $env:CODE_SERVER_PORT = $port
    $tls = Ensure-DevTls
    $startArgs = @(
        "--bind-addr", "${hostAddr}:$port",
        "--disable-telemetry",
        "--disable-update-check",
        "--disable-workspace-trust"
    )
    $internalPort = $null
    if ($tls.enabled) {
        # code-server 4.151 在 Windows 下启用 TLS 时扩展宿主会因 tls-proxy 句柄 IPC 报 write ENOTSUP，
        # 改为让 code-server 仅监听本机内部端口，由 scripts/https-proxy.mjs 在对外端口终结 TLS。
        $proxyMode = $true
        $internalPort = if ($env:CODE_SERVER_INTERNAL_PORT) {
            $env:CODE_SERVER_INTERNAL_PORT
        } elseif (([int]$port + 10000) -le 65535 -and ([int]$port + 10000) -ne [int]$port) {
            "$([int]$port + 10000)"
        } else {
            "$([int]$port + 1)"
        }
        $startArgs[1] = "127.0.0.1:$internalPort"
    }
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
    $scheme = if ($tls.enabled) { "https" } else { "http" }
    Write-Host "Open ${scheme}://127.0.0.1:$port/ or ${scheme}://<LAN-IP>:$port/ to use code-server."
    if ($proxyMode) {
        Write-Host "Bind: ${hostAddr}:$port (https-proxy -> 127.0.0.1:$internalPort) | Config: $config | Node: $node"
        Write-Host "Certificate setup page: ${scheme}://<LAN-IP>:$port/__runfold/setup"
    } else {
        Write-Host "Bind: ${hostAddr}:$port | Config: $config | Node: $node"
    }
    Write-Host "Workspace: $workspace"
    $args = $startArgs
}

if ($proxyMode) {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $node
    $psi.UseShellExecute = $false
    foreach ($arg in (@($entry) + $paths + $args)) {
        $psi.ArgumentList.Add([string]$arg)
    }
    # 先设置证书路径等环境变量，让 code-server 及其扩展宿主继承（供插件检测并展示证书下载入口）；
    # 注意不能提前设置 CODE_SERVER_HOST：code-server 会读取该环境变量覆盖 --bind-addr，导致内部端口暴露到所有网卡。
    $env:CODE_SERVER_PORT = $port
    $env:CODE_SERVER_TLS_CERT = $tls.cert
    $env:CODE_SERVER_TLS_KEY = $tls.key
    $codeServerProcess = [System.Diagnostics.Process]::Start($psi)
    $env:CODE_SERVER_HOST = $hostAddr
    $env:CODE_SERVER_INTERNAL_PORT = $internalPort
    $proxyPath = Join-Path $PSScriptRoot "https-proxy.mjs"
    $proxyExitCode = 0
    try {
        & $node $proxyPath
        $proxyExitCode = $LASTEXITCODE
    } finally {
        if ($codeServerProcess -and -not $codeServerProcess.HasExited) {
            $codeServerProcess.Kill()
        }
    }
    exit $proxyExitCode
}

& $node $entry @paths @args
exit $LASTEXITCODE
