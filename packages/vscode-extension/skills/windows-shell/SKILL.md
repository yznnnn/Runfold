---
name: windows-shell
description: 在 Windows 上通过 run_command 执行命令、编写 cmd 或 PowerShell 脚本，以及处理引号、编码、路径、进程、端口、网络与常见系统查询时使用。提供 cmd 与 PowerShell 的决策流程和可靠写法，避免把 Linux 命令套用到 Windows。
platforms: [windows]
metadata:
  prompt-hook: 在 Windows 上调用 run_command 之前，必须先调用 load_skill("windows-shell") 并遵循其中的规则；不要凭记忆直接写 Windows 命令。
---

# Windows 命令执行指南

本技能适用于运行在 Windows 上的 Agent 环境：`run_command` 默认通过 `cmd.exe` 执行，不是 bash。遇到命令执行、脚本编写、系统查询、编码或引号问题时按下面流程处理。

## 先做选择，不要默认开 shell

1. **文件读取、检索、修改优先用内置工具**：`read_file`、`search_files`、`write_file`、`edit_file`。不要用 `type`、`findstr`、`copy`、`del`、`powershell Get-Content` 代替它们。
2. **简单任务用 cmd 内建命令**：目录列表、创建/复制/移动/删除（注意不可逆操作先确认）、查看环境变量、启动简单程序。
3. **结构化查询、网络请求、JSON/文本处理、复杂逻辑用 PowerShell**：
   - 简单 cmd 任务直接执行，不要先做一堆 `where pwsh` / `dir` 探测；
   - 确实需要 PowerShell 且不确定时再 `where pwsh`；优先 `pwsh`（PowerShell 7），其次 `powershell`（Windows PowerShell 5.1）；
   - PowerShell 只用简短的 `-Command "..."` 单行表达式；复杂逻辑、多行文本、here-string 一律用 `write_file` 写成 `.ps1` 文件再执行。

## 硬规则（必须遵守）

- **不要直接使用 Linux/bash 命令**：`ls`、`cat`、`grep`、`find`、`head`、`tail`、`rm`、`cp`、`mv`、`touch`、`sed`、`awk`、`chmod` 在 cmd 中都不存在。需要时改用 cmd 等价命令或 PowerShell cmdlet。
- **`wmic` 已在新版 Windows 移除**：查询系统/硬件/进程信息用 `Get-CimInstance`（如 `Get-CimInstance Win32_Processor`、`Get-CimInstance Win32_OperatingSystem`）。
- **cmd 引号规则**：cmd 不识别反斜杠转义 `\"`。不要在一行 `powershell -Command` 里嵌套双引号、中文标签或管道 `|`，引号会提前闭合，后半段被 cmd 当作独立命令执行。复杂命令写成 `.ps1` 文件。
- **不要在 cmd 里塞多行 PowerShell 或 here-string**：`run_command` 经 `cmd.exe` 执行，命令里的换行、`@' ... '@` 会破坏解析，常见表现为静默失败（exit 1、无输出）或「此时不应有 )」。多行逻辑必须在 `write_file` 写出的 `.ps1` 文件里，再用 `-File` 执行。
- **不要用 `echo` 逐行拼脚本**：在 cmd 里用 `echo` 写 `.ps1` 很容易被括号、`&`、`|`、引号和中文击穿；需要创建脚本时直接用 `write_file` 工具。
- **脚本编码**：`write_file` 写出的是 UTF-8 无 BOM 文件，Windows PowerShell 5.1 默认按系统 ANSI（中文为 GBK）读取 `.ps1`，含中文会乱码或语法报错。
  - 首选：脚本只用 ASCII 字符；或确认 `where pwsh` 存在并用 `pwsh -NoProfile -File 脚本.ps1`；
  - 必须用 Windows PowerShell 5.1 且脚本含中文时，显式按 UTF-8 读取：`powershell -NoProfile -Command "$s=[IO.File]::ReadAllText('脚本.ps1',[Text.Encoding]::UTF8); Invoke-Expression $s"`；
  - 用户要求使用 `powershell.exe` 时不要改用 `pwsh`，按上一条显式 UTF-8 或纯 ASCII 处理。
- **不确定命令是否存在先用 `where 命令名` 探测**，不要在同一 Step 并行发多条同类命令重复失败。
- **路径含空格一律加双引号**；PowerShell 中以引号开头的可执行文件路径必须用调用运算符 `& "C:\Program Files\App\app.exe"`。
- **启动监听端口的服务前先检查端口占用**：`netstat -ano | findstr :端口`；被占用时换空闲端口（如 3000、5173、8090），不要强杀已有进程。
- **后台服务不要阻塞命令**：使用 `start "" /b 命令` 或 `Start-Process`，并重定向日志；不要在前台运行不会退出的服务。
- **失败先读错误信息再重试**：遇到 `不是内部或外部命令`、`无法将...识别为 cmdlet`、编码乱码、`此时不应有` 时，按本技能对照表换写法，不要原样重复。
- **不要过度验证**：完成主要操作后用一条简短命令确认关键结果即可，不必反复列目录、查进程详情或做多轮格式转换；用户只要求输出结果时直接给出结果。
- **内容检索优先用内置 `search_files`**；必须用命令行时用 `findstr /s /n /i /c:"关键词" *.*`（cmd）或 `Select-String`（PowerShell），不要写大段 PowerShell 脚本做全文搜索。

## 常见任务速查

| 任务 | cmd 写法 | PowerShell 写法 |
| --- | --- | --- |
| 列目录 | `dir /b` | `Get-ChildItem` |
| 递归找文件 | `dir /s /b *.ts` | `Get-ChildItem -Recurse -Filter *.ts` |
| 查端口占用 | `netstat -ano \| findstr :8080` | `Get-NetTCPConnection -LocalPort 8080` |
| 结束进程树 | `taskkill /PID 1234 /T /F` | `Stop-Process -Id 1234 -Force` |
| 系统信息 | 不适用 | `Get-CimInstance Win32_OperatingSystem` |
| HTTP 请求 | `curl.exe -s URL` | `Invoke-WebRequest -Uri URL` 或 `curl.exe` |
| 环境变量 | `echo %PATH%` / `set VAR=值` | `$env:PATH` / `$env:VAR = "值"` |
| 查看进程 | `tasklist` | `Get-Process` |
| 提取 JSON 字段 | 不适用 | `(Get-Content -Raw data.json \| ConvertFrom-Json).service.port` |
| 读取含空格/`&` 路径 | `type "my notes & more.txt"` | `Get-Content -LiteralPath 'my notes & more.txt'` |

更多对照与可用模板见：

- `references/cmd-vs-powershell.md`：常见 Linux 任务在 cmd / PowerShell 下的写法与注意事项；
- `references/scripting-patterns.md`：引号、编码、JSON、HTTP、进程、端口、后台启动的可靠模板。

## 输出与退出码

- 每次执行后检查退出码和 stderr/stdout；失败时根据错误类型修正命令，而不是盲目重试。
- 下载、写入、删除等有副作用的操作先确认目标路径与范围；删除前确认不是用户未创建的文件。
- 需要中文输出时注意 cmd 默认代码页可能为 GBK；`chcp 65001` 只改控制台代码页，不改变脚本文件编码。
