import { spawn } from "node:child_process";
import type { CommandResult } from "@runfold/agent-runtime";
import { requireWorkspaceRoot } from "./workspace-root.ts";

const MAX_OUTPUT_CHARS = 48 * 1024;
const HEAD_TAIL_RATIO = 0.65;
/** 字节级保留头/尾的预算，确保超长命令输出在字符截断前也不丢尾部 */
const HEAD_BYTE_BUDGET = 192 * 1024;
const TAIL_BYTE_BUDGET = 192 * 1024;
const OUTPUT_FALLBACK_ENCODINGS = [
  "gb18030",
  "gbk",
  "big5",
  "shift_jis",
  "euc-kr",
  "windows-1252",
];

/**
 * 解码命令输出。Windows 下 cmd 及其子进程通常按系统代码页（中文系统为 GBK）
 * 输出，不能直接按 UTF-8 解码，否则会出现大量乱码替换符。
 */
function decodeOutput(bytes: Buffer): string {
  if (bytes.length === 0) {
    return "";
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // 不是合法 UTF-8，继续按常见本地编码尝试
  }
  const relaxedUtf8 = new TextDecoder("utf-8").decode(bytes);
  if (!relaxedUtf8.replace(/\uFFFD+$/, "").includes("\uFFFD")) {
    return relaxedUtf8;
  }
  for (const encoding of OUTPUT_FALLBACK_ENCODINGS) {
    try {
      const decoded = new TextDecoder(encoding).decode(bytes);
      if (!decoded.includes("\uFFFD")) {
        return decoded;
      }
    } catch {
      // 当前运行环境不支持该编码，继续尝试下一种
    }
  }
  return bytes.toString("utf8");
}

/** 纯文本输出截断：保留头（默认 65%）与尾（35%），中段标注省略信息 */
export function truncateCommandText(
  text: string,
  maxChars: number = MAX_OUTPUT_CHARS,
  headRatio: number = HEAD_TAIL_RATIO,
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const budget = Math.max(16, maxChars);
  const markerReserve = Math.min(160, Math.floor(budget * 0.2));
  const available = Math.max(2, budget - markerReserve);
  const headLen = Math.max(1, Math.floor(available * headRatio));
  const tailLen = Math.max(1, available - headLen);
  const omittedChars = Math.max(0, text.length - headLen - tailLen);
  const marker = `\n…[输出过长已截断：省略中间约 ${omittedChars} 字符（共 ${text.length} 字符），如需完整输出请缩小范围或重定向到文件后分段读取]…\n`;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

/** 分头尾有界缓存子进程输出字节，丢弃中段时统计省略字节数，避免内存无上限增长 */
class HeadTailBytes {
  private readonly head: Buffer[] = [];
  private readonly tail: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private omittedBytes = 0;

  push(chunk: Buffer): void {
    let offset = 0;
    if (this.headBytes < HEAD_BYTE_BUDGET) {
      const take = Math.min(chunk.length, HEAD_BYTE_BUDGET - this.headBytes);
      this.head.push(chunk.subarray(0, take));
      this.headBytes += take;
      offset = take;
    }
    if (offset < chunk.length) {
      const rest = chunk.subarray(offset);
      this.tail.push(rest);
      this.tailBytes += rest.length;
      while (this.tailBytes > TAIL_BYTE_BUDGET && this.tail.length > 0) {
        const excess = this.tailBytes - TAIL_BYTE_BUDGET;
        const first = this.tail[0]!;
        if (first.length <= excess) {
          this.tail.shift();
          this.tailBytes -= first.length;
          this.omittedBytes += first.length;
        } else {
          this.tail[0] = first.subarray(excess);
          this.tailBytes -= excess;
          this.omittedBytes += excess;
        }
      }
    }
  }

  toLimitedOutput(): string {
    if (this.omittedBytes === 0) {
      return truncateCommandText(decodeOutput(Buffer.concat([...this.head, ...this.tail])));
    }
    const head = decodeOutput(Buffer.concat(this.head));
    const tail = decodeOutput(Buffer.concat(this.tail));
    const marker = `\n…[命令输出过大：已省略中段约 ${this.omittedBytes} 字节，保留开头与末尾输出]…\n`;
    return truncateCommandText(`${head}${marker}${tail}`);
  }
}

export function runWorkspaceCommand(
  workspaceRoot: string,
  command: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<CommandResult> {
  const root = requireWorkspaceRoot(workspaceRoot);
  const timeoutMs = Math.min(Math.max(1000, Math.floor(options?.timeoutMs ?? 60000)), 300000);
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      cancelled: true,
    });
  }

  return new Promise<CommandResult>((resolve) => {
    const isWindows = process.platform === "win32";
    const child = isWindows
      ? spawn(command, {
          cwd: root,
          env: process.env,
          shell: true,
          windowsHide: true,
        })
      : spawn("/bin/bash", ["-lc", command], { cwd: root, env: process.env });

    const stdoutBuffer = new HeadTailBytes();
    const stderrBuffer = new HeadTailBytes();
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let exitCode: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
      (stream === "stdout" ? stdoutBuffer : stderrBuffer).push(chunk);
    };

    function finish(code: number | null) {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
      signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code,
        stdout: stdoutBuffer.toLimitedOutput(),
        stderr: stderrBuffer.toLimitedOutput(),
        timedOut,
        ...(cancelled ? { cancelled: true } : {}),
      });
    }

    function terminateChild() {
      if (isWindows && child.pid) {
        try {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
            windowsHide: true,
          });
          killer.on("error", () => child.kill());
        } catch {
          child.kill();
        }
      } else {
        child.kill("SIGKILL");
      }
    }

    // 兜底：即使进程树未清理成功或管道未关闭，终止后也保证返回
    function settleAfterKill() {
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(exitCode);
      }, 1500);
    }

    function onAbort() {
      if (settled) {
        return;
      }
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
      }
      terminateChild();
      settleAfterKill();
    }

    child.stdout.on("data", (chunk: Buffer) => {
      append("stdout", chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      append("stderr", chunk);
    });
    child.on("error", (error) => {
      append("stderr", Buffer.from(String(error), "utf8"));
      finish(null);
    });
    child.on("close", (code) => {
      finish(code ?? exitCode);
    });
    // 后台启动的子进程（如 start /b）可能继承 stdout/stderr 管道，
    // 导致 shell 已退出但 close 事件一直不触发；命令结束后短暂等待输出排空即收尾。
    child.on("exit", (code) => {
      exitCode = code;
      if (settled) {
        return;
      }
      graceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(exitCode);
      }, 300);
    });

    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
      settleAfterKill();
    }, timeoutMs);
  });
}
