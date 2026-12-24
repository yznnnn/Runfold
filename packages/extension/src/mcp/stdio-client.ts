import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpCallToolResult {
  content?: unknown[];
  isError?: boolean;
  structuredContent?: unknown;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export interface StdioClientOptions {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  /** Windows 下通过 cmd 启动 .cmd/.bat 或裸命令（如 npx）时需要 shell */
  shell?: boolean;
  log: (line: string) => void;
  onToolsChanged?: () => void;
}

function quoteWindowsArg(value: string): string {
  if (!value || /[\s"&|<>^()%!]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

const PROTOCOL_VERSION = "2025-11-25";
const DEFAULT_TIMEOUT_MS = 60000;
const CONNECT_TIMEOUT_MS = 10000;
const MAX_TOOL_PAGES = 10;

export class StdioMcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;
  private closing = false;
  tools: McpToolDescriptor[] = [];

  constructor(private readonly options: StdioClientOptions) {}

  get connected(): boolean {
    return Boolean(this.child) && !this.closed && !this.closing;
  }

  async connect(): Promise<McpToolDescriptor[]> {
    this.log(`[mcp:${this.options.name}] 启动：${this.options.command} ${this.options.args.join(" ")}`);
    const useShell = process.platform === "win32" && this.options.shell === true;
    const child = useShell
      ? spawn(
          [this.options.command, ...this.options.args].map(quoteWindowsArg).join(" "),
          {
            cwd: this.options.cwd,
            env: { ...process.env, ...(this.options.env ?? {}) },
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            shell: true,
          },
        )
      : spawn(this.options.command, this.options.args, {
          cwd: this.options.cwd,
          env: { ...process.env, ...(this.options.env ?? {}) },
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
    this.child = child;
    this.closed = false;
    this.closing = false;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.onStdout(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) {
          this.log(`[mcp:${this.options.name}:stderr] ${line}`);
        }
      }
    });
    child.on("error", (error) => {
      this.failAll(new Error(`MCP 进程错误：${error.message}`));
    });
    child.on("exit", (code, signal) => {
      const wasClosing = this.closing;
      this.closed = true;
      this.log(`[mcp:${this.options.name}] 进程退出 code=${code ?? "null"} signal=${signal ?? "null"}`);
      if (!wasClosing) {
        this.failAll(new Error(`MCP 服务器已退出（code=${code ?? "null"}）`));
      }
    });

    try {
      const connectTimeout = Math.min(
        this.options.timeoutMs ?? CONNECT_TIMEOUT_MS,
        CONNECT_TIMEOUT_MS,
      );
      const initResult = (await this.request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "native-agent-code-server", version: "1.0.0" },
        },
        { timeoutMs: connectTimeout },
      )) as Record<string, unknown> | undefined;
      const negotiated =
        typeof initResult?.protocolVersion === "string"
          ? initResult.protocolVersion
          : PROTOCOL_VERSION;
      this.log(`[mcp:${this.options.name}] 已连接，协议版本 ${negotiated}`);
      this.notify("notifications/initialized", {});
      this.tools = await this.listTools(connectTimeout);
      this.log(`[mcp:${this.options.name}] 发现 ${this.tools.length} 个工具`);
      return this.tools;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async refreshTools(): Promise<McpToolDescriptor[]> {
    if (!this.connected) {
      return [];
    }
    this.tools = await this.listTools(
      Math.min(this.options.timeoutMs ?? CONNECT_TIMEOUT_MS, CONNECT_TIMEOUT_MS),
    );
    return this.tools;
  }

  private async listTools(timeoutMs?: number): Promise<McpToolDescriptor[]> {
    const tools: McpToolDescriptor[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = (await this.request(
        "tools/list",
        cursor ? { cursor } : {},
        timeoutMs !== undefined ? { timeoutMs } : {},
      )) as Record<string, unknown> | undefined;
      const rawTools = Array.isArray(result?.tools) ? result.tools : [];
      for (const item of rawTools) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const record = item as Record<string, unknown>;
        const name = typeof record.name === "string" ? record.name : "";
        if (!name) {
          continue;
        }
        const annotations =
          record.annotations && typeof record.annotations === "object" && !Array.isArray(record.annotations)
            ? (record.annotations as Record<string, unknown>)
            : undefined;
        tools.push({
          name,
          ...(typeof record.title === "string" ? { title: record.title } : {}),
          description:
            typeof record.description === "string" && record.description.trim()
              ? record.description.trim()
              : name,
          ...(record.inputSchema && typeof record.inputSchema === "object"
            ? { inputSchema: record.inputSchema as Record<string, unknown> }
            : {}),
          ...(annotations ? { annotations } : {}),
        });
      }
      const nextCursor = result?.nextCursor;
      if (typeof nextCursor !== "string" || !nextCursor) {
        break;
      }
      cursor = nextCursor;
    }
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<McpCallToolResult> {
    if (!this.connected) {
      throw new Error("MCP 服务器未连接");
    }
    const result = await this.request(
      "tools/call",
      { name, arguments: args },
      { signal: options.signal, timeoutMs: options.timeoutMs },
    );
    return (result && typeof result === "object" ? result : {}) as McpCallToolResult;
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<unknown> {
    if (this.closed || !this.child) {
      return Promise.reject(new Error("MCP 服务器未连接"));
    }
    if (options.signal?.aborted) {
      const error = new Error("操作已中止");
      error.name = "AbortError";
      return Promise.reject(error);
    }
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = (): void => {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
        }
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        this.notify("notifications/cancelled", { requestId: id, reason: "用户中止" });
        const error = new Error("操作已中止");
        error.name = "AbortError";
        reject(error);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`MCP 请求超时（${method}，${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        timer,
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.closed || !this.child) {
      return;
    }
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: unknown): void {
    const child = this.child;
    if (!child || child.stdio[0].destroyed) {
      return;
    }
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.log(
        `[mcp:${this.options.name}] 写入失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const rawLine = this.buffer.slice(0, newlineIndex).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (rawLine.trim()) {
        this.handleLine(rawLine);
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > 4 * 1024 * 1024) {
      this.log(`[mcp:${this.options.name}] stdout 单行超长，已丢弃缓冲`);
      this.buffer = "";
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.log(`[mcp:${this.options.name}] 忽略非 JSON 输出：${line.slice(0, 200)}`);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return;
    }
    const record = message as Record<string, unknown>;
    if (typeof record.id === "number" || typeof record.id === "string") {
      const numericId = typeof record.id === "number" ? record.id : Number(record.id);
      const pending = Number.isFinite(numericId) ? this.pending.get(numericId) : undefined;
      if (pending) {
        if (record.error && typeof record.error === "object") {
          const errorRecord = record.error as Record<string, unknown>;
          const messageText =
            typeof errorRecord.message === "string" ? errorRecord.message : JSON.stringify(record.error);
          pending.reject(new Error(`MCP 错误（${pending.method}）：${messageText}`));
        } else {
          pending.resolve(record.result);
        }
        return;
      }
      // 服务器发起的请求（如 sampling / roots）：首期不支持，返回方法未找到
      if (typeof record.method === "string") {
        this.write({
          jsonrpc: "2.0",
          id: record.id,
          error: { code: -32601, message: `Client does not support ${record.method}` },
        });
      }
      return;
    }
    if (typeof record.method === "string") {
      if (record.method === "notifications/tools/list_changed") {
        this.options.onToolsChanged?.();
      }
      return;
    }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  async close(): Promise<void> {
    if (this.closing) {
      return;
    }
    this.closing = true;
    const child = this.child;
    this.child = undefined;
    this.failAll(new Error("MCP 服务器已关闭"));
    if (!child) {
      this.closed = true;
      return;
    }
    try {
      child.stdin.end();
    } catch {
      // 忽略关闭 stdin 时的异常
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        this.killChild(child);
        finish();
      }, 500);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        finish();
      });
      // 进程可能已经退出
      if (child.exitCode !== null) {
        clearTimeout(timer);
        finish();
      }
    });
    this.closed = true;
  }

  private killChild(child: ChildProcessWithoutNullStreams): void {
    if (child.exitCode !== null || !child.pid) {
      return;
    }
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => child.kill());
      } catch {
        child.kill();
      }
    } else {
      child.kill("SIGKILL");
    }
  }

  private log(line: string): void {
    this.options.log(line);
  }
}
