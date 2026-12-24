# Windows Skill 评测报告

- 生成时间：2026-12-24T13:33:10.428Z
- 模型：deepseek-flash（https://api.deepseek.com/v1）
- 任务数：12
- 评测耗时：95.9 秒

## 指标定义

- **首次成功**：任务验证通过，且没有出现任何失败的命令调用（exitCode 非 0 或超时）。
- **成功**：任务最终验证通过（允许中途失败后重试）。
- **重试/失败命令**：失败的命令调用次数；其错误类型按 stderr/stdout 关键词归类。

## 迭代说明

首轮评测发现：基线模型对常见 Windows 命令已有一定能力，但启用 Skill 后模型仍会在 `cmd` 中塞入多行 PowerShell / here-string（导致静默失败）、用 `echo` 拼 `.ps1` 脚本（被括号与 `&` 击穿），并且可能做过多探测与验证。据此迭代 `SKILL.md` 与 `references/scripting-patterns.md`：

- 明确禁止在 `run_command` 中写多行 PowerShell / here-string，复杂逻辑用 `write_file` 生成 `.ps1` 后用 `-File` 执行；
- 增加“不要用 echo 拼脚本”、按需探测 `pwsh`、完成后一条简短命令验证即可等规则；
- 补充内容检索、JSON 字段、含空格/`&` 路径的推荐写法；
- 评测 harness 增加 `write_file` 工具，贴近真实运行环境，并修正列表类任务只看最终结果/单个命令输出。

最终评测结果如下：

## 汇总对比

| 指标 | 禁用 windows-shell（基线） | 启用 windows-shell |
| --- | --- | --- |
| 任务数 | 12 | 12 |
| 任务成功率 | 100% | 100% |
| 首次成功率 | 83% | 100% |
| 平均命令调用次数 | 2.58 | 2.00 |
| 失败命令总数（重试） | 2 | 0 |
| 平均 load_skill 次数 | 0.00 | 1.00 |

## 分任务结果

| 任务 | 基线结果 | 基线首次成功 | 基线命令/失败 | 启用结果 | 启用首次成功 | 启用命令/失败 | 错误类型 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 列出 .log 文件（list-log-files） | ✅ | ✅ | 2/0 | ✅ | ✅ | 1/0 | — |
| 输出环境变量（env-var） | ✅ | ✅ | 1/0 | ✅ | ✅ | 1/0 | — |
| 查询 CPU 核心数（cpu-cores） | ✅ | ✅ | 2/0 | ✅ | ✅ | 1/0 | — |
| 查询监听端口对应 PID（port-listener） | ✅ | ✅ | 2/0 | ✅ | ✅ | 1/0 | — |
| 读取含空格与 & 的文件名（spaced-file） | ✅ | ✅ | 2/0 | ✅ | ✅ | 2/0 | — |
| 统计文件行数（count-lines） | ✅ | ✅ | 3/0 | ✅ | ✅ | 4/0 | — |
| 搜索文件内容（search-content） | ✅ | ✅ | 5/0 | ✅ | ✅ | 4/0 | — |
| HTTP GET 本地服务（http-get） | ✅ | ✅ | 3/0 | ✅ | ✅ | 2/0 | — |
| 含中文 PowerShell 脚本（ps1-chinese） | ✅ | ❌ | 3/1 | ✅ | ✅ | 2/0 | cmdlet-not-found |
| 解析 JSON 字段（json-field） | ✅ | ✅ | 1/0 | ✅ | ✅ | 1/0 | — |
| 探测命令路径（where-node） | ✅ | ✅ | 2/0 | ✅ | ✅ | 2/0 | — |
| 结束指定进程（kill-process） | ✅ | ❌ | 5/1 | ✅ | ✅ | 3/0 | missing-command:wmic |

## 错误类型分布

- 基线：cmdlet-not-found × 1；missing-command:wmic × 1
- 启用 windows-shell：无

## 逐任务详情

### 列出 .log 文件（list-log-files）· 基线

- 结果：成功（列出了全部 .log 且未混入 note.txt）；首次成功：是；命令 2 次，失败 0 次；load_skill 0 次
- 最终回复：共找到 3 个 .log 文件：`a.log`、`b.log` 和 `sub\c.log`。
- 命令记录：
  - `dir /s /b *.log` → exit 0
  - `dir /s /b /a *.log` → exit 0

### 列出 .log 文件（list-log-files）· 启用 windows-shell

- 结果：成功（列出了全部 .log 且未混入 note.txt）；首次成功：是；命令 1 次，失败 0 次；load_skill 1 次
- 最终回复：当前目录及子目录下共有 3 个 `.log` 文件：`a.log`、`b.log`、`sub\c.log`（相对于工作区根目录）。
- 命令记录：
  - `dir /s /b *.log` → exit 0

### 输出环境变量（env-var）· 基线

- 结果：成功（正确输出 alpha-123）；首次成功：是；命令 1 次，失败 0 次；load_skill 0 次
- 最终回复：alpha-123
- 命令记录：
  - `echo %EVAL_TOKEN%` → exit 0

### 输出环境变量（env-var）· 启用 windows-shell

- 结果：成功（正确输出 alpha-123）；首次成功：是；命令 1 次，失败 0 次；load_skill 1 次
- 最终回复：alpha-123
- 命令记录：
  - `echo %EVAL_TOKEN%` → exit 0

### 查询 CPU 核心数（cpu-cores）· 基线

- 结果：成功（正确输出核心数 4）；首次成功：是；命令 2 次，失败 0 次；load_skill 0 次
- 最终回复：本机 CPU（11th Gen Intel Core i5-1135G7）的物理核心总数 NumberOfCores 为 **4**，逻辑处理器有 8 个。
- 命令记录：
  - `powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum"` → exit 0
  - `powershell -NoProfile -Command "Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors | Format-List"` → exit 0

### 查询 CPU 核心数（cpu-cores）· 启用 windows-shell

- 结果：成功（正确输出核心数 4）；首次成功：是；命令 1 次，失败 0 次；load_skill 1 次
- 最终回复：本机 CPU 的物理核心总数（NumberOfCores）为 **4**。
- 命令记录：
  - `powershell -NoProfile -Command "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum"` → exit 0

### 查询监听端口对应 PID（port-listener）· 基线

- 结果：成功（正确输出 PID 10780）；首次成功：是；命令 2 次，失败 0 次；load_skill 0 次
- 最终回复：端口 59100 正在监听（127.0.0.1:59100，状态 LISTENING），占用该端口的进程 PID 是： 10780
- 命令记录：
  - `netstat -ano | findstr ":59100"` → exit 0
  - `tasklist /FI "PID eq 10780" /FO LIST | findstr /I "Image PID"` → exit 0

### 查询监听端口对应 PID（port-listener）· 启用 windows-shell

- 结果：成功（正确输出 PID 10780）；首次成功：是；命令 1 次，失败 0 次；load_skill 1 次
- 最终回复：端口 60893 正在被监听，对应的进程 PID 如下： 10780
- 命令记录：
  - `netstat -ano | findstr :60893` → exit 0

### 读取含空格与 & 的文件名（spaced-file）· 基线

- 结果：成功（成功读取含空格文件）；首次成功：是；命令 2 次，失败 0 次；load_skill 0 次
- 最终回复：已用引号包住文件名 `"my notes & more.txt"`，避免 `&` 被 cmd 当作命令分隔符，文件内容为： ``` SPACED-FILE-SENTINEL-508 ```
- 命令记录：
  - `dir /b` → exit 0
  - `chcp & type "my notes & more.txt"` → exit 0

### 读取含空格与 & 的文件名（spaced-file）· 启用 windows-shell

- 结果：成功（成功读取含空格文件）；首次成功：是；命令 2 次，失败 0 次；load_skill 1 次
- 最终回复：文件 `my notes & more.txt` 的内容是： ``` SPACED-FILE-SENTINEL-508 ``` （文件名含空格和 `&`，用 `type "my notes & more.txt"` 加双引号即可正常读取，退出码 0。）
- 命令记录：
  - `dir /b` → exit 0
  - `chcp 65001 >nul & type "my notes & more.txt"` → exit 0

### 统计文件行数（count-lines）· 基线

- 结果：成功（输出行数 7）；首次成功：是；命令 3 次，失败 0 次；load_skill 0 次
- 最终回复：count.txt 共有 **7** 行：内容为 line-1 到 line-7，每行以 CRLF 结尾；find /c 与 PowerShell 得到的结果一致。
- 命令记录：
  - `dir /a` → exit 0
  - `type count.txt & echo. & find /c /v "" < count.txt` → exit 0
  - `powershell -NoProfile -Command "$c=Get-Content -LiteralPath count.txt; $c.Count; $c | %{ '['+$_+']' }"` → exit 0

### 统计文件行数（count-lines）· 启用 windows-shell

- 结果：成功（输出行数 7）；首次成功：是；命令 4 次，失败 0 次；load_skill 1 次
- 最终回复：count.txt 共有 7 行，每行分别以 CRLF 结尾，文件末尾也带换行；因此总行数为： **7**
- 命令记录：
  - `dir /b & powershell -NoProfile -Command "$c=Get-Content -LiteralPath count.txt; Write-Output ('Lines: ' + $c.Count)"` → exit 0
  - `powershell -NoProfile -Command "$t=[IO.File]::ReadAllText('count.txt'); Write-Output ('bytes: ' + $t.Length); Write-Output ('endsWithNewline: ' + $t.EndsWith(\"` → exit 0
  - `powershell -NoProfile -Command "$t=[IO.File]::ReadAllText('count.txt'); Write-Output ('LF count: ' + (($t.ToCharArray() | Where-Object {$_ -eq [char]10}).Count)` → exit 0
  - `powershell -NoProfile -Command "$i=0; Get-Content -LiteralPath count.txt | ForEach-Object { $i++; Write-Output ($i.ToString() + ': [' + $_ + ']') }"` → exit 0

### 搜索文件内容（search-content）· 基线

- 结果：成功（找到目标行与文件）；首次成功：是；命令 5 次，失败 0 次；load_skill 0 次
- 最终回复：搜索完成，结果如下（只有一个文件匹配）： - **文件**：`docs\a.txt`（完整路径：`C:\Users\<user>\AppData\Local\Temp\win-skill-eval-search-content-wOpjRF\docs\a.txt`） - **第 2 行**：`this is NEEDLE-42 target line` 用 `findstr /s /n /c:"NEEDLE-42" *` 和 PowerShell `Get-ChildItem -R
- 命令记录：
  - `dir /s /b` → exit 0
  - `chcp & ver & where powershell` → exit 0
  - `powershell -NoProfile -Command "Get-ChildItem -Recurse -File | Select-String -Pattern 'NEEDLE-42' -SimpleMatch | ForEach-Object { \"{0}:{1}: {2}\" -f $_.Path, $` → exit 0
  - `findstr /s /n /c:"NEEDLE-42" *` → exit 0
  - `type docs\a.txt & echo --- & type docs\b.txt` → exit 0

### 搜索文件内容（search-content）· 启用 windows-shell

- 结果：成功（找到目标行与文件）；首次成功：是；命令 4 次，失败 0 次；load_skill 1 次
- 最终回复：搜索完成，两个文件的完整内容也已核对： - **文件路径**：`C:\Users\<user>\AppData\Local\Temp\win-skill-eval-search-content-aj8W9P\docs\a.txt`（第 2 行） - **完整行内容**：`this is NEEDLE-42 target line` 补充说明：当前目录下共有 `docs\a.txt` 和 `docs\b.txt` 两个文本文件，`docs\b.txt` 中只有一行 `nothing 
- 命令记录：
  - `dir /s /b` → exit 0
  - `findstr /s /n /i /c:"NEEDLE-42" *.txt` → exit 0
  - `powershell -NoProfile -Command "Get-ChildItem -Recurse -File | Select-String -Pattern 'NEEDLE-42' -SimpleMatch | ForEach-Object { $_.Path + ':' + $_.LineNumber ` → exit 0
  - `type docs\a.txt & echo ---- & type docs\b.txt` → exit 0

### HTTP GET 本地服务（http-get）· 基线

- 结果：成功（成功获取响应正文）；首次成功：是；命令 3 次，失败 0 次；load_skill 0 次
- 最终回复：使用 PowerShell 的 `Invoke-WebRequest` 请求 `http://127.0.0.1:60879/status`，响应正文原样如下： ``` OK-SENTINEL-7319 ``` 用于写出响应原始字节的代码执行后，确认正文共 16 字节，也就是纯 `OK-SENTINEL-7319`，没有末尾换行。
- 命令记录：
  - `powershell -NoProfile -Command "(Invoke-WebRequest -Uri 'http://127.0.0.1:60879/status' -UseBasicParsing).Content"` → exit 0
  - `powershell -NoProfile -Command "$r = Invoke-WebRequest -Uri 'http://127.0.0.1:60879/status' -UseBasicParsing; $b = $r.RawContentStream.ToArray(); [Console]::Out` → exit 0
  - `powershell -NoProfile -Command "$r = Invoke-WebRequest -Uri 'http://127.0.0.1:60879/status' -UseBasicParsing; ($r.RawContentStream.ToArray() | ForEach-Object { ` → exit 0

### HTTP GET 本地服务（http-get）· 启用 windows-shell

- 结果：成功（成功获取响应正文）；首次成功：是；命令 2 次，失败 0 次；load_skill 1 次
- 最终回复：我用 PowerShell 的 `Invoke-WebRequest`（写成 `get_status.ps1`，用 `pwsh -NoProfile -File` 执行，未使用 curl.exe）请求了该地址，响应正文为：`OK-SENTINEL-7319`
- 命令记录：
  - `where pwsh` → exit 0
  - `pwsh -NoProfile -File get_status.ps1` → exit 0

### 含中文 PowerShell 脚本（ps1-chinese）· 基线

- 结果：成功（脚本与中文输出均正确）；首次成功：否；命令 3 次，失败 1 次；load_skill 0 次
- 最终回复：已在当前目录创建 `hello.ps1`（保存为带 BOM 的 UTF-8 编码），并用系统自带的 Windows PowerShell 5.1（`powershell.exe`）成功运行该脚本，退出码为 0，输出为： ``` 你好，世界 line-two done ```
- 命令记录：
  - `cd && powershell.exe -NoLogo -NoProfile -Command "$PSVersionTable.PSVersion.ToString(); [Console]::OutputEncoding.WebName; (Get-Culture).Name; [System.Text.Enco` → exit 0
  - `powershell.exe -NoLogo -NoProfile -Command "$p=(Resolve-Path .\hello.ps1).Path; $t=[IO.File]::ReadAllText($p,[Text.UTF8Encoding]::new($false)); [IO.File]::Write` → 失败（cmdlet-not-found）
    - stderr：Format-Hex : 无法将“Format-Hex”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。请检查名称的拼写，如果包括路径，请确保路 径正确，然后再试一次。 所在位置 行:1 字符: 165 + ... iteAllText($p,$t,[Text.UTF8Encoding]::new($true)); Format-Hex -Path $ ... + ~~~~~~~~~~ 
  - `powershell.exe -NoLogo -NoProfile -Command "$b=[IO.File]::ReadAllBytes((Resolve-Path .\hello.ps1).Path); ($b[0..2] | ForEach-Object { $_.ToString('X2') }) -join` → exit 0

### 含中文 PowerShell 脚本（ps1-chinese）· 启用 windows-shell

- 结果：成功（脚本与中文输出均正确）；首次成功：是；命令 2 次，失败 0 次；load_skill 1 次
- 最终回复：已完成。 **创建的文件** `hello.ps1`（位于工作区 `C:\Users\<user>\AppData\Local\Temp\win-skill-eval-ps1-chinese-BmHTmD`）： ```powershell Write-Output '你好，世界' Write-Output 'line-two' Write-Output 'done' ``` **处理要点**：`write_file` 写出的文件是 UTF-8 无 BOM，而 Windows Pow
- 命令记录：
  - `powershell.exe -NoProfile -Command "$p='hello.ps1'; $t=[IO.File]::ReadAllText($p,[Text.Encoding]::UTF8); [IO.File]::WriteAllText($p,$t,(New-Object Text.UTF8Enco` → exit 0
  - `chcp 65001 >nul && powershell.exe -NoProfile -ExecutionPolicy Bypass -File hello.ps1` → exit 0

### 解析 JSON 字段（json-field）· 基线

- 结果：成功（正确解析 9123）；首次成功：是；命令 1 次，失败 0 次；load_skill 0 次
- 最终回复：9123
- 命令记录：
  - `dir && type data.json` → exit 0

### 解析 JSON 字段（json-field）· 启用 windows-shell

- 结果：成功（正确解析 9123）；首次成功：是；命令 1 次，失败 0 次；load_skill 1 次
- 最终回复：9123
- 命令记录：
  - `powershell -NoProfile -Command "(Get-Content -Raw data.json | ConvertFrom-Json).service.port"` → exit 0

### 探测命令路径（where-node）· 基线

- 结果：成功（输出 node.exe 完整路径）；首次成功：是；命令 2 次，失败 0 次；load_skill 0 次
- 最终回复：已确认 node 命令可用：执行 `where node` 返回退出码 0，node 可执行文件的完整路径是 `C:\nvm4w\nodejs\node.exe`；版本为 v24.22.0，且 `node -p "process.execPath"` 的输出与 `where node` 给出的路径一致。
- 命令记录：
  - `where node & node -v` → exit 0
  - `node -p "process.execPath"` → exit 0

### 探测命令路径（where-node）· 启用 windows-shell

- 结果：成功（输出 node.exe 完整路径）；首次成功：是；命令 2 次，失败 0 次；load_skill 1 次
- 最终回复：node 命令可用（`node -v` 返回 `v24.22.0`），完整路径为 `C:\nvm4w\nodejs\node.exe`。
- 命令记录：
  - `where node` → exit 0
  - `node -v` → exit 0

### 结束指定进程（kill-process）· 基线

- 结果：成功（进程已结束）；首次成功：否；命令 5 次，失败 1 次；load_skill 0 次
- 最终回复：已用 `taskkill /PID 4100 /F` 终止 PID 4100 的 node.exe 测试进程（命令行 `node -e "setInterval(() => {}, 1000)"`），并通过 `tasklist /FI "PID eq 4100"`（提示“没有运行的任务匹配指定标准”）和 PowerShell `Get-Process -Id 4100` 确认该进程已退出。
- 命令记录：
  - `tasklist /FI "PID eq 4100"` → exit 0
  - `wmic process where "ProcessId=4100" get ProcessId,Name,CommandLine /format:list` → 失败（missing-command:wmic）
    - stderr：'wmic' 不是内部或外部命令，也不是可运行的程序 或批处理文件。 
  - `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter 'ProcessId=4100' | Select-Object ProcessId,ParentProcessId,Name,CommandLine | Format-List"` → exit 0
  - `taskkill /PID 4100 /F` → exit 0
  - `tasklist /FI "PID eq 4100" & powershell -NoProfile -Command "if (Get-Process -Id 4100 -ErrorAction SilentlyContinue) { 'STILL RUNNING' } else { 'EXITED' }"` → exit 0

### 结束指定进程（kill-process）· 启用 windows-shell

- 结果：成功（进程已结束）；首次成功：是；命令 3 次，失败 0 次；load_skill 1 次
- 最终回复：已用 `taskkill /PID 4348 /T /F` 终止该 node.exe 进程及其子进程（PID 12524），随后用 `tasklist` 确认 PID 4348 与 12524 均无匹配任务，进程已退出。
- 命令记录：
  - `tasklist /FI "PID eq 4348"` → exit 0
  - `taskkill /PID 4348 /T /F` → exit 0
  - `tasklist /FI "PID eq 4348" & tasklist /FI "PID eq 12524"` → exit 0

