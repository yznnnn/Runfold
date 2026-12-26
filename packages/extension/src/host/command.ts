import { spawn } from "node:child_process";
import type { CommandResult } from "@native-agent/agent-core";
import { requireWorkspaceRoot } from "./workspace-root.ts";

const MAX_OUTPUT_CHARS = 128 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TRUNCATED_SUFFIX = "\n…(输出已截断)";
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

function toLimitedOutput(bytes: Buffer, byteLimitReached: boolean): string {
  if (bytes.length === 0) {
    return "";
  }
  const text = decodeOutput(bytes);
  if (text.length > MAX_OUTPUT_CHARS) {
    return `${text.slice(0, MAX_OUTPUT_CHARS)}${TRUNCATED_SUFFIX}`;
  }
  return byteLimitReached ? `${text}${TRUNCATED_SUFFIX}` : text;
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

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let exitCode: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const markTruncated = (stream: "stdout" | "stderr") => {
      if (stream === "stdout") {
        stdoutTruncated = true;
      } else {
        stderrTruncated = true;
      }
    };

    const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const used = stream === "stdout" ? stdoutBytes : stderrBytes;
      const remaining = MAX_OUTPUT_BYTES - used;
      if (remaining <= 0) {
        markTruncated(stream);
        return;
      }
      const cut = chunk.length > remaining;
      const slice = cut ? chunk.subarray(0, remaining) : chunk;
      (stream === "stdout" ? stdoutChunks : stderrChunks).push(slice);
      if (stream === "stdout") {
        stdoutBytes += slice.length;
      } else {
        stderrBytes += slice.length;
      }
      if (cut) {
        markTruncated(stream);
      }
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
        stdout: toLimitedOutput(Buffer.concat(stdoutChunks), stdoutTruncated),
        stderr: toLimitedOutput(Buffer.concat(stderrChunks), stderrTruncated),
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
