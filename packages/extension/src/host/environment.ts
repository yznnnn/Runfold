import * as os from "node:os";
import * as path from "node:path";

/** 生成注入系统提示词的运行环境说明，与 runCommand 实际使用的 shell 保持一致 */
export function describeRuntimeEnvironment(workspaceRoot?: string): string {
  const isWindows = process.platform === "win32";
  const osLabel = isWindows
    ? "Windows"
    : process.platform === "darwin"
      ? "macOS"
      : os.type();
  const lines = [`- 操作系统：${osLabel}（${process.platform} ${os.release()}）`];
  if (workspaceRoot) {
    lines.push(`- 工作区根目录：${workspaceRoot}${isWindows ? "（Windows 路径，使用反斜杠 \\）" : ""}`);
  }
  const codeServerPort = (process.env.CODE_SERVER_PORT ?? "").trim();
  if (/^\d+$/.test(codeServerPort)) {
    const portNumber = Number(codeServerPort);
    if (portNumber > 0 && portNumber <= 65535) {
      lines.push(`- code-server 正在使用的端口：${portNumber}（启动 HTTP 服务时请避开此端口）`);
    }
  }
  if (isWindows) {
    const shellName = path.basename(process.env.ComSpec || "cmd.exe");
    lines.push(`- run_command 通过 ${shellName} 执行。`);
  } else {
    lines.push("- run_command 通过 /bin/bash -lc 执行（bash 语法）。");
  }
  return lines.join("\n");
}
