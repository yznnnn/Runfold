import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";

const REQUEST_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const STDERR_TAIL_LIMIT = 4096;

export interface SpeechTranscribePayload {
  type: "transcribe";
  modelPath: string;
  tokensPath: string;
  language: string;
  numThreads: number;
  sampleRate: number;
  pcmBase64: string;
}

export interface SpeechTranscribeResponse {
  text: string;
  lang?: string;
}

interface SpeechWorkerOptions {
  workerPath: string;
  distDir: string;
  log: (line: string) => void;
}

/**
 * 语音识别子进程客户端：懒启动、空闲自动回收、超时终止；
 * 推理引擎为跨平台的 sherpa-onnx WASM，无需按平台注入动态库路径。
 */
export class SpeechWorkerClient {
  private child?: ChildProcessWithoutNullStreams;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: SpeechTranscribeResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private idleTimer?: NodeJS.Timeout;

  constructor(private readonly options: SpeechWorkerOptions) {}

  async transcribe(payload: Omit<SpeechTranscribePayload, "type">): Promise<SpeechTranscribeResponse> {
    if (!fs.existsSync(this.options.workerPath)) {
      throw new Error("本地语音识别引擎文件缺失（dist/speech-worker.js），请重新构建并安装扩展");
    }
    const child = this.ensureWorker();
    this.clearIdleTimer();
    const id = this.nextId++;
    return new Promise<SpeechTranscribeResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          this.options.log("[speech] 本地语音识别超时，终止识别进程");
          this.child?.kill();
          reject(new Error("本地语音识别超时，请重试"));
        }
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ type: "transcribe", ...payload, id })}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  stop(): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null) {
      child.kill();
    }
    this.rejectAllPending(new Error("本地语音识别已关闭"));
  }

  private createWorkerEnv(): NodeJS.ProcessEnv {
    return { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const child = spawn(process.execPath, [this.options.workerPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.createWorkerEnv(),
      windowsHide: true,
    });
    this.child = child;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.handleStderr(chunk));
    child.on("error", (error) => {
      this.options.log(`[speech] 启动本地语音识别进程失败：${error.message}`);
      this.handleExit(child, `无法启动本地语音识别进程：${error.message}`);
    });
    child.on("exit", (code, signal) => {
      const detail = signal ? `signal=${signal}` : `code=${String(code)}`;
      const tail = this.stderrTail.trim();
      this.options.log(`[speech] 本地语音识别进程退出（${detail}）${tail ? `：${tail}` : ""}`);
      this.handleExit(child, `本地语音识别进程异常退出（${detail}）${tail ? `：${tail}` : ""}`);
    });
    return child;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) {
        this.handleResponseLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleStderr(chunk: string): void {
    this.stderrTail = `${this.stderrTail}${chunk}`.slice(-STDERR_TAIL_LIMIT);
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) {
        this.options.log(`[speech] ${line.trim()}`);
      }
    }
  }

  private handleResponseLine(line: string): void {
    let message: {
      id?: unknown;
      ok?: unknown;
      text?: unknown;
      lang?: unknown;
      error?: unknown;
    };
    try {
      message = JSON.parse(line);
    } catch {
      this.options.log(`[speech] 忽略无法解析的识别结果：${line.slice(0, 120)}`);
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok === true) {
      entry.resolve({
        text: typeof message.text === "string" ? message.text : "",
        ...(typeof message.lang === "string" && message.lang ? { lang: message.lang } : {}),
      });
      if (this.pending.size === 0) {
        this.scheduleIdleStop();
      }
      return;
    }
    entry.reject(new Error(typeof message.error === "string" ? message.error : "本地语音识别失败"));
  }

  private handleExit(child: ChildProcessWithoutNullStreams, message: string): void {
    if (this.child !== child) {
      return;
    }
    this.child = undefined;
    this.clearIdleTimer();
    this.rejectAllPending(new Error(message));
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private scheduleIdleStop(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.pending.size === 0 && this.child) {
        this.child.kill();
      }
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
}
