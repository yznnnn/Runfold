# Windows 脚本与命令可靠模板

## 1. 选择 shell

- `run_command` 在 Windows 上默认使用 `cmd.exe`。
- 需要 PowerShell 能力时先探测版本：

```bat
where pwsh
```

- 有 `pwsh`（PowerShell 7）时优先使用，UTF-8 与重定向行为更可靠：

```bat
pwsh -NoProfile -ExecutionPolicy Bypass -File script.ps1
```

- 只有 Windows PowerShell 5.1 时：

```bat
powershell -NoProfile -ExecutionPolicy Bypass -File script.ps1
```

## 2. 写入 .ps1 脚本与编码

`write_file` 产生 UTF-8 无 BOM 文件；PowerShell 5.1 会用系统 ANSI 编码（中文环境为 GBK）读取无 BOM 的 `.ps1`。

- 用 `write_file` 创建 `.ps1`，不要在 cmd 里用 echo 拼脚本。
- 最稳妥：脚本只含 ASCII 字符；中文通过参数或数据文件传入。
- 可以先探测并优先使用 `pwsh -NoProfile -File script.ps1`（PowerShell 7 按 UTF-8 读取）；
- 必须写中文且只能使用 PowerShell 5.1（用户要求 `powershell.exe`）时，先写脚本，再显式按 UTF-8 读取执行：

```bat
powershell -NoProfile -Command "$s=[IO.File]::ReadAllText('script.ps1',[Text.Encoding]::UTF8); Invoke-Expression $s"
```

- 输出中文时如控制台乱码，可在 PowerShell 中先设置 `[Console]::OutputEncoding=[Text.Encoding]::UTF8`，或 `chcp 65001 >nul`。
- `chcp 65001` 只改变当前控制台代码页，不解决脚本文件被按 ANSI 解析的问题。

## 3. 引号与特殊字符

- cmd 中不识别 `\"` 转义；不要在 `cmd` 一行里嵌套 `powershell -Command "... \"...\" ..."`。
- 路径含空格一律加引号；PowerShell 调用带引号的可执行文件用 `&`：

```powershell
& "C:\Program Files\App\app.exe" --version
```

- 需要传多行文本、JSON 或复杂表达式给 PowerShell 时，不要拼在命令行里，用 `write_file` 写成 `.ps1` 后用 `-File` 执行。
- **禁止在 `cmd` 一行命令里放多行 PowerShell 或 here-string**（`@' ... '@`）：`run_command` 通过 cmd 执行，换行、`@'`、括号和引号会导致静默失败（exit 1 无输出）或「此时不应有 )」。一律改为 `write_file` 生成脚本文件再执行。
- 不要用 `echo` 逐行拼脚本；括号、`&`、`|`、百分号和中文都容易破坏 cmd 解析。
- 在 cmd 中使用管道时 `|` 两侧不要有未转义的双引号；`findstr` 匹配串含特殊字符可用 `/c:"完整字符串"`。
- 路径含空格或 `&` 等 cmd 特殊字符时整段加双引号，例如 `type "my notes & more.txt"`；PowerShell 用 `-LiteralPath`。

## 4. 常见任务模板

### 查看系统与硬件信息（替代已移除的 wmic）

```powershell
Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber
Get-CimInstance Win32_Processor | Select-Object Name, NumberOfCores, NumberOfLogicalProcessors
```

### 检查端口占用

```bat
netstat -ano | findstr :8080
```

```powershell
Get-NetTCPConnection -LocalPort 8080 -State Listen |
  Select-Object LocalAddress, LocalPort, OwningProcess
```

找到 PID 后查看进程：

```bat
tasklist /fi "PID eq 1234"
```

结束整个进程树（确认后再执行）：

```bat
taskkill /PID 1234 /T /F
```

### 后台启动服务并保留日志

cmd：

```bat
start "" /b cmd /c "node server.js > server.log 2>&1"
```

PowerShell：

```powershell
Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory (Get-Location) `
  -RedirectStandardOutput "server.log" -RedirectStandardError "server.err.log" -WindowStyle Hidden
```

启动前先确认端口空闲；启动后用浏览器或 `curl.exe -sSI http://127.0.0.1:端口/` 验证。

### HTTP 请求与 JSON

```powershell
$response = Invoke-RestMethod -Uri "https://api.example.com/items" -Method Get
$response | ConvertTo-Json -Depth 4
```

需要代理或精确控制请求头时使用 `curl.exe`：

```bat
curl.exe -sS -L -H "Accept: application/json" "https://api.example.com/items"
```

### 环境变量

cmd 中只对当前命令生效：

```bat
set "NODE_ENV=production" && node app.js
```

PowerShell 中：

```powershell
$env:NODE_ENV = "production"
node app.js
```

### 搜索与批量处理

文件内部搜索优先使用内置 `search_files`，确实需要命令行时：

```powershell
Select-String -Path .\src\*.ts -Pattern "TODO" -CaseSensitive
```

### 长路径

默认路径上限约 260 字符；遇到长路径错误时可使用扩展前缀：

```text
\\?\C:\Very\Long\Path\...
```

## 5. 排错顺序

1. 看退出码与 stderr/stdout，区分「命令不存在」「参数错误」「权限不足」「编码问题」。
2. `不是内部或外部命令`：用 `where 命令名` 确认路径，或改用等价 cmd/PowerShell 命令。
3. `无法将...识别为 cmdlet`：检查拼写与是否在错误的 shell 中使用了 cmd 语法。
4. 乱码或脚本语法错误：检查脚本编码、是否误用 bash 语法、是否在 cmd 中嵌套了引号。
5. 路径空格导致参数被拆开：补双引号；PowerShell 加 `&`。
6. 同一命令连续失败时换方案（写脚本文件），不要原样重复。
