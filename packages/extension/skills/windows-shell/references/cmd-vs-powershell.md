# Linux / cmd / PowerShell 命令对照

本文件在需要把 Linux 习惯迁移到 Windows 时按需查阅。`run_command` 的默认 shell 是 `cmd.exe`。

## 文件与目录

| 目的 | Linux | cmd | PowerShell |
| --- | --- | --- | --- |
| 当前目录 | `pwd` | `cd` | `Get-Location` |
| 列目录 | `ls -la` | `dir /a` | `Get-ChildItem -Force` |
| 只看文件名 | `ls` | `dir /b` | `(Get-ChildItem).Name` |
| 递归找文件 | `find . -name "*.ts"` | `dir /s /b *.ts` | `Get-ChildItem -Recurse -Filter *.ts` |
| 看文件内容 | `cat file` | `type file` | `Get-Content file` |
| 前 N 行 | `head -n 20 file` | 无内建，用 PowerShell | `Get-Content file -TotalCount 20` |
| 后 N 行 | `tail -n 20 file` | 无内建，用 PowerShell | `Get-Content file -Tail 20` |
| 搜文本 | `grep -rn "foo" .` | `findstr /s /n /i "foo" *` | `Select-String -Path .\**\*.ts -Pattern "foo"` |
| 复制 | `cp a b` | `copy a b` | `Copy-Item a b` |
| 移动 | `mv a b` | `move a b` | `Move-Item a b` |
| 删除文件 | `rm a` | `del a` | `Remove-Item a` |
| 删除目录 | `rm -rf dir` | `rmdir /s /q dir` | `Remove-Item dir -Recurse -Force` |
| 建目录 | `mkdir dir` | `mkdir dir` | `New-Item -ItemType Directory -Path dir` |
| 写文件 | `echo x > f` | `echo x > f` | `Set-Content f "x"` |

提示：文件读写、代码检索优先用内置 `read_file` / `search_files` / `write_file` / `edit_file`，不要为了搜索源码去拼 `findstr`。

## 系统与进程

| 目的 | cmd | PowerShell |
| --- | --- | --- |
| 进程列表 | `tasklist` | `Get-Process` |
| 按名称/端口查进程 | 组合 `netstat -ano` + `tasklist /fi` | `Get-NetTCPConnection -LocalPort 8080` + `Get-Process -Id` |
| 结束进程 | `taskkill /PID 1234 /T /F` | `Stop-Process -Id 1234 -Force` |
| 系统版本 | `ver` | `Get-CimInstance Win32_OperatingSystem` |
| CPU / 显卡 | 不要用 `wmic`（已移除） | `Get-CimInstance Win32_Processor` |
| 服务状态 | `sc query 名称` | `Get-Service 名称` |
| 环境变量 | `set` / `echo %PATH%` | `Get-ChildItem Env:` / `$env:PATH` |

## 网络

| 目的 | cmd | PowerShell |
| --- | --- | --- |
| 端口监听 | `netstat -ano \| findstr :8080` | `Get-NetTCPConnection -LocalPort 8080 -State Listen` |
| HTTP GET | `curl.exe -s http://127.0.0.1:8080/` | `Invoke-WebRequest -Uri http://127.0.0.1:8080/ -UseBasicParsing` |
| 下载 | `curl.exe -L -o out.zip URL` | `Invoke-WebRequest -Uri URL -OutFile out.zip` |
| 看到响应头 | `curl.exe -sSI URL` | `Invoke-WebRequest -Method Head` |

注意：Windows PowerShell 5.1 中 `curl` 可能是 `Invoke-WebRequest` 的别名，参数与 `curl.exe` 不同。需要 curl 语法时明确写 `curl.exe`。`curl.exe` 在 Windows 10 1803+ 通常自带；不确定时先 `where curl.exe`。

## PowerShell 特有的书写规则

- 调用带引号的程序路径必须用 `&`：
  ```powershell
  & "C:\Program Files\dotnet\dotnet.exe" build
  ```
- 逻辑运算符两侧的 cmdlet 调用用括号分组：
  ```powershell
  if ((Test-Path $a) -and (Test-Path $b)) { ... }
  ```
- 递归遍历对象或注册表时显式写 `-Depth`，避免截断：
  ```powershell
  Get-ChildItem -Recurse -Depth 3
  ```
- PowerShell 7.4+ 在重定向原生程序输出时会保留字节流；老版本 PowerShell 5.1 可能改写编码，写入日志文件后出现乱码时改用 `Out-File -Encoding utf8` 或显式转换 UTF-8。
- 命令找不到时检查 `$env:PATH`；`where 命令名`（cmd）可快速确认可执行文件位置。
