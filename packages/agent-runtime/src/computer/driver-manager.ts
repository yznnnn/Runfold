import path from "node:path";
import type { ComputerPanelCommand, ComputerPanelEvent, ComputerPanelStatus } from "@runfold/protocol";
import type { McpCallToolResult } from "../mcp/stdio-client.ts";
import { CUA_DRIVER_VERSION } from "./release.ts";
import {
  defaultComputerClientFactory,
  type ComputerClient,
  type ComputerClientFactory,
} from "./client.ts";
import { ComputerGrant } from "./grant.ts";
import {
  computeActionOverlayPoint,
  parseDesktopObservation,
  type DesktopFrameGeometry,
} from "./coordinates.ts";
import {
  DesktopFrameStreamer,
  DISPLAY_FRAME_ARGS,
  computeAdaptiveIntervalMs,
} from "./frame-streamer.ts";
import { ComputerPanelInputMapper } from "./panel-input.ts";
import { ComputerBudget, ComputerLock } from "./lock.ts";
import {
  ensureDriverInstalled,
  getDriverInstallInfo,
  type DriverInstallProgress,
  type EnsureDriverInstalledOptions,
} from "./release-store.ts";

export interface ComputerRuntimeStatus {
  platformSupported: boolean;
  enabled: boolean;
  driverInstalled: boolean;
  driverRunning: boolean;
  driverVersion: string;
  preparing: boolean;
  progressText?: string;
  error?: string;
  activeSessionId?: string;
  streaming: boolean;
  takeover: boolean;
}

export interface ComputerCallContext {
  sessionId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  turnKey?: object | string;
  atomicUnits?: number;
}

export interface ComputerDriverManagerOptions {
  globalStorageDir: string;
  bundledZipDir?: string;
  fetchImpl?: typeof fetch;
  resolveDownloadFetch?: () => Promise<typeof fetch | null>;
  verifySignature?: (exePath: string) => Promise<boolean>;
  log: (line: string) => void;
  clientFactory?: ComputerClientFactory;
  /** 投影专用独立 MCP 进程客户端工厂（与模型控制连接隔离，避免长批次阻塞推流） */
  captureClientFactory?: ComputerClientFactory;
  /** 空闲帧间隔（默认 200ms = 5fps） */
  streamerIntervalMs?: number;
  /** 活跃/接管期帧间隔（默认 45ms，配合编码耗时形成约 10–11fps 闭环） */
  activeStreamerIntervalMs?: number;
  ensureInstalledImpl?: (options: EnsureDriverInstalledOptions) => Promise<string>;
  platformSupported?: boolean;
  maxActionCalls?: number;
  maxAtomicActions?: number;
  maxDurationMs?: number;
  now?: () => number;
}

function errorResult(text: string): McpCallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function describeModelActionLabel(upstreamTool: string, args: Record<string, unknown>): string {
  switch (upstreamTool) {
    case "click":
      return args.element_token ? "点击元素" : `点击坐标 (${String(args.x ?? "")}, ${String(args.y ?? "")})`;
    case "type_text":
      return `输入文本：${String(args.text ?? "").slice(0, 24)}`;
    case "press_key":
      return `按键 ${String(args.key ?? "")}`;
    case "set_value":
      return "设置输入值";
    case "scroll":
      return `滚动 ${String(args.direction ?? "")}`;
    case "drag":
      return "拖拽鼠标";
    case "run_steps":
      return `批量执行 ${Array.isArray(args.steps) ? args.steps.length : 0} 步`;
    case "launch_app":
      return "启动应用";
    case "bring_to_front":
      return "切换窗口到前台";
    default:
      return upstreamTool;
  }
}

function isConnectionError(error: unknown): boolean {
  const message = errorMessage(error);
  return (
    message.includes("MCP 服务器已退出") ||
    message.includes("MCP 服务器未连接") ||
    message.includes("MCP 服务器已关闭") ||
    message.includes("MCP 进程错误") ||
    message.includes("EPIPE")
  );
}

/** Cua Driver 生命周期、MCP 连接、互斥锁、动作预算与会话级授权的统一管理器 */
export class ComputerDriverManager {
  private readonly options: ComputerDriverManagerOptions;
  private readonly platformSupported: boolean;
  private readonly grants: ComputerGrant;
  private readonly lock: ComputerLock;
  private readonly budget: ComputerBudget;
  private readonly listeners = new Set<(status: ComputerRuntimeStatus) => void>();
  private readonly panelListeners = new Set<(event: ComputerPanelEvent) => void>();
  private readonly inflight = new Map<string, Set<AbortController>>();
  private readonly inputMapper = new ComputerPanelInputMapper();
  private readonly userInputQueue: ComputerPanelCommand[] = [];

  private enabled = true;
  private disposed = false;
  private client?: ComputerClient;
  private connecting?: Promise<ComputerClient>;
  private installing?: Promise<string>;
  private preparing = false;
  private progressText?: string;
  private driverInstalled = false;
  private driverExePath?: string;
  private installError?: string;
  private lastError?: string;
  private frameClient?: ComputerClient;
  private frameConnecting?: Promise<ComputerClient>;
  private streamer?: DesktopFrameStreamer;
  private streamingActive = false;
  private lastFrameGeometry?: DesktopFrameGeometry;
  private lastModelShotGeometry?: DesktopFrameGeometry;
  private takeover = false;
  private observationRequired = false;
  private userInputDraining = false;
  private activeModelActions = 0;
  private streamStateReady = false;
  private frameMaxDimension = 1920;
  private frameViewportWidth = 0;
  private streamActivityUntil = 0;
  private readonly idleIntervalMs: number;
  private readonly activeIntervalMs: number;

  constructor(options: ComputerDriverManagerOptions) {
    this.options = options;
    this.platformSupported = options.platformSupported ?? process.platform === "win32";
    const now = options.now ?? (() => Date.now());
    this.idleIntervalMs = options.streamerIntervalMs ?? 200;
    this.activeIntervalMs =
      options.activeStreamerIntervalMs ?? Math.min(45, this.idleIntervalMs);
    this.grants = new ComputerGrant(now);
    this.lock = new ComputerLock({ now });
    this.budget = new ComputerBudget({
      ...(options.maxActionCalls !== undefined ? { maxActionCalls: options.maxActionCalls } : {}),
      ...(options.maxAtomicActions !== undefined
        ? { maxAtomicActions: options.maxAtomicActions }
        : {}),
      ...(options.maxDurationMs !== undefined ? { maxDurationMs: options.maxDurationMs } : {}),
      now,
    });
    void this.refreshInstallState();
  }

  onDidChange(listener: (status: ComputerRuntimeStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    const status = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        // 状态监听器异常不影响驱动生命周期
      }
    }
  }

  getStatus(): ComputerRuntimeStatus {
    const error = this.installError ?? this.lastError;
    return {
      platformSupported: this.platformSupported,
      enabled: this.enabled,
      driverInstalled: this.driverInstalled,
      driverRunning: Boolean(this.client && this.client.connected !== false),
      driverVersion: CUA_DRIVER_VERSION,
      preparing: this.preparing,
      ...(this.progressText ? { progressText: this.progressText } : {}),
      ...(error ? { error } : {}),
      ...(this.lock.getOwner() ? { activeSessionId: this.lock.getOwner() } : {}),
      streaming: Boolean(this.streamer?.running),
      takeover: this.takeover,
    };
  }

  async refreshInstallState(): Promise<boolean> {
    try {
      const info = await getDriverInstallInfo(this.options.globalStorageDir);
      const changed = this.driverInstalled !== info.installed;
      this.driverInstalled = info.installed;
      if (info.installed) {
        this.driverExePath = info.driverExePath;
      }
      if (changed) {
        this.emitChange();
      }
      return info.installed;
    } catch {
      return false;
    }
  }

  isSessionGranted(sessionId: string): boolean {
    return this.grants.isGranted(sessionId);
  }

  revokeSessionGrant(sessionId: string): void {
    this.grants.revoke(sessionId);
    this.abortSessionCalls(sessionId);
    this.lock.release(sessionId);
    this.budget.clearSession(sessionId);
    this.emitChange();
  }

  /** 会话删除或关闭时清理授权、预算、互斥锁并中止在途调用 */
  clearSession(sessionId: string): void {
    this.revokeSessionGrant(sessionId);
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    if (!enabled) {
      void this.stopConnection();
    }
    this.emitChange();
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.enabled = false;
    await this.stopConnection();
    this.listeners.clear();
    this.panelListeners.clear();
  }

  /** 显式准备 / 修复驱动（供设置页按钮与后台预热调用） */
  prepareDriver(): Promise<string> {
    if (this.installing) {
      return this.installing;
    }
    this.preparing = true;
    this.progressText = "正在准备电脑控制驱动...";
    this.installError = undefined;
    this.emitChange();
    const task = this.runEnsureInstalled()
      .then(async (exePath) => {
        this.driverExePath = exePath;
        this.driverInstalled = true;
        this.installError = undefined;
        this.options.log(`[computer] Cua Driver 已就绪：${exePath}`);
        return exePath;
      })
      .catch((error) => {
        this.installError = errorMessage(error);
        throw error;
      })
      .finally(() => {
        this.preparing = false;
        this.progressText = undefined;
        this.installing = undefined;
        this.emitChange();
      });
    this.installing = task;
    return task;
  }

  private runEnsureInstalled(): Promise<string> {
    const ensureImpl = this.options.ensureInstalledImpl ?? ensureDriverInstalled;
    const progressHandler = (progress: DriverInstallProgress): void => {
      this.progressText = progress.message;
      this.emitChange();
    };
    return ensureImpl({
      globalStorageDir: this.options.globalStorageDir,
      ...(this.options.bundledZipDir ? { bundledZipDir: this.options.bundledZipDir } : {}),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.resolveDownloadFetch
        ? { resolveDownloadFetch: this.options.resolveDownloadFetch }
        : {}),
      ...(this.options.verifySignature
        ? { verifySignature: this.options.verifySignature }
        : {}),
      onProgress: progressHandler,
    });
  }

  private async ensureClient(): Promise<ComputerClient> {
    if (!this.enabled || this.disposed) {
      throw new Error("电脑控制已关闭");
    }
    if (!this.platformSupported) {
      throw new Error("当前版本仅支持 Windows 桌面控制");
    }
    if (this.client && this.client.connected !== false) {
      return this.client;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = (async () => {
      const exePath = this.driverExePath ?? (await this.prepareDriver());
      if (!this.enabled || this.disposed) {
        throw new Error("电脑控制已关闭");
      }
      const factory = this.options.clientFactory ?? defaultComputerClientFactory;
      const client = factory({
        driverExePath: exePath,
        cwd: path.dirname(exePath),
        log: this.options.log,
      });
      try {
        await client.connect?.();
      } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
      }
      if (this.disposed || !this.enabled) {
        await client.close().catch(() => undefined);
        throw new Error("电脑控制已关闭");
      }
      this.client = client;
      this.lastError = undefined;
      this.emitChange();
      return client;
    })().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private invalidateClient(client: ComputerClient): void {
    if (this.client === client) {
      this.client = undefined;
    }
    void client.close().catch(() => undefined);
  }

  private async runOnClient<T>(
    sessionId: string,
    externalSignal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let set = this.inflight.get(sessionId);
    if (!set) {
      set = new Set();
      this.inflight.set(sessionId, set);
    }
    set.add(controller);
    const onExternalAbort = (): void => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    try {
      return await run(controller.signal);
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      set.delete(controller);
      if (set.size === 0) {
        this.inflight.delete(sessionId);
      }
    }
  }

  private abortSessionCalls(sessionId: string): void {
    for (const controller of this.inflight.get(sessionId) ?? []) {
      controller.abort();
    }
  }

  private abortAllCalls(): void {
    for (const sessionId of [...this.inflight.keys()]) {
      this.abortSessionCalls(sessionId);
    }
  }

  private async stopConnection(): Promise<void> {
    this.abortAllCalls();
    this.grants.clear();
    this.lock.releaseAll();
    this.budget.clear();
    this.takeover = false;
    this.inputMapper.reset();
    this.userInputQueue.length = 0;
    this.streamer?.stop();
    await this.closeFrameClient();
    const client = this.client;
    this.client = undefined;
    if (client) {
      await client.close().catch(() => undefined);
    }
    if (!this.enabled) {
      this.emitPanelState("unavailable", { message: "电脑控制已关闭" });
    }
    this.emitChange();
  }

  // ── Phase 2：投影取流与人工接管 ─────────────────────────────────────────

  onComputerPanelEvent(listener: (event: ComputerPanelEvent) => void): () => void {
    this.panelListeners.add(listener);
    return () => {
      this.panelListeners.delete(listener);
    };
  }

  private emitPanelEvent(event: ComputerPanelEvent): void {
    for (const listener of this.panelListeners) {
      try {
        listener(event);
      } catch {
        // 面板监听器异常不影响控制链路
      }
    }
  }

  private emitPanelState(
    status: ComputerPanelStatus,
    extra: { message?: string; error?: string } = {},
  ): void {
    const geometry = this.lastFrameGeometry;
    this.emitPanelEvent({
      type: "state",
      status,
      takeover: this.takeover,
      ...(geometry ? { screenWidth: geometry.screenWidth, screenHeight: geometry.screenHeight } : {}),
      ...(extra.message !== undefined
        ? { message: extra.message }
        : this.takeover
          ? { message: "手动接管中" }
          : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
    });
  }

  isTakeover(): boolean {
    return this.takeover;
  }

  get isProjectionStreaming(): boolean {
    return Boolean(this.streamer?.running);
  }

  async setStreamingActive(active: boolean): Promise<void> {
    if (active === this.streamingActive && (!active || this.streamer?.running)) {
      return;
    }
    this.streamingActive = active;
    if (!active) {
      this.streamStateReady = false;
      this.streamer?.stop();
      if (this.enabled && !this.disposed) {
        this.emitPanelState(this.takeover ? "takeover" : "paused", { message: "已暂停画面" });
      }
      return;
    }
    if (!this.enabled || this.disposed || !this.platformSupported) {
      this.emitPanelState("unavailable", {
        message: this.platformSupported ? "电脑控制未启用" : "当前版本仅支持 Windows 桌面控制",
      });
      return;
    }
    try {
      await this.ensureFrameClient();
      if (!this.streamingActive || !this.enabled || this.disposed) {
        return;
      }
      this.ensureStreamer();
      this.streamStateReady = false;
      this.streamer!.start();
      this.emitPanelState(this.takeover ? "takeover" : "streaming", {
        message: this.takeover ? "手动接管中" : "正在连接桌面画面…",
      });
    } catch (error) {
      this.emitPanelState("error", { error: `启动桌面投影失败：${errorMessage(error)}` });
    }
  }

  /** 关闭投影标签页：停止取帧循环并关闭专用取帧连接，不影响模型控制连接 */
  async closeProjection(): Promise<void> {
    this.streamingActive = false;
    this.streamer?.stop();
    await this.closeFrameClient();
    if (this.takeover) {
      this.setTakeover(false);
    } else {
      this.emitPanelState("idle", { message: "已停止画面推流" });
    }
  }

  setTakeover(enabled: boolean): void {
    if (enabled) {
      if (!this.enabled || this.disposed || this.takeover) {
        return;
      }
      this.takeover = true;
      this.observationRequired = true;
      this.inputMapper.reset();
      this.userInputQueue.length = 0;
      this.abortAllCalls();
      this.lock.releaseAll();
      this.emitPanelState("takeover", { message: "手动接管中（AI 已暂停）" });
      this.streamer?.kick();
      return;
    }
    if (!this.takeover) {
      return;
    }
    this.takeover = false;
    this.observationRequired = true;
    this.inputMapper.reset();
    this.userInputQueue.length = 0;
    this.emitPanelState(this.streamer?.running ? "streaming" : "paused", {
      message: "已交还 AI，下次动作前需重新截图观察",
    });
    this.streamer?.kick();
  }

  stopComputerControl(): void {
    this.grants.clear();
    this.abortAllCalls();
    this.lock.releaseAll();
    this.budget.clear();
    this.takeover = false;
    this.observationRequired = true;
    this.inputMapper.reset();
    this.userInputQueue.length = 0;
    this.emitPanelState(this.streamer?.running ? "streaming" : "paused", {
      message: "已停止电脑控制并撤销所有会话授权",
    });
    this.streamer?.kick();
  }

  async handleUserInput(command: ComputerPanelCommand): Promise<void> {
    if (
      command.type !== "mouse" &&
      command.type !== "wheel" &&
      command.type !== "key" &&
      command.type !== "text"
    ) {
      return;
    }
    if (!this.takeover || !this.enabled || this.disposed) {
      return;
    }
    const last = this.userInputQueue[this.userInputQueue.length - 1];
    if (
      command.type === "mouse" &&
      command.action === "move" &&
      last?.type === "mouse" &&
      last.action === "move"
    ) {
      this.userInputQueue[this.userInputQueue.length - 1] = command;
    } else {
      this.userInputQueue.push(command);
    }
    void this.drainUserInputQueue();
  }

  private async drainUserInputQueue(): Promise<void> {
    if (this.userInputDraining) {
      return;
    }
    this.userInputDraining = true;
    try {
      while (this.userInputQueue.length > 0 && this.takeover && this.enabled && !this.disposed) {
        const item = this.userInputQueue.shift()!;
        if (item.type !== "mouse" && item.type !== "wheel" && item.type !== "key" && item.type !== "text") {
          continue;
        }
        const geometry = this.lastFrameGeometry;
        if (!geometry) {
          continue;
        }
        const calls = this.inputMapper.map(item, geometry);
        if (calls.length === 0) {
          continue;
        }
        try {
          const client = await this.ensureClient();
          if (!this.takeover || !this.enabled) {
            break;
          }
          for (const call of calls) {
            await client.callTool(call.tool, call.args, { timeoutMs: 15_000 });
          }
          this.noteStreamActivity();
        } catch (error) {
          this.options.log(`[computer] 接管输入执行失败：${errorMessage(error)}`);
          if (isConnectionError(error) && this.client) {
            this.invalidateClient(this.client);
          }
          if (this.takeover) {
            this.emitPanelState("takeover", {
              message: "手动接管中",
              error: `输入下发失败：${errorMessage(error)}`,
            });
          }
        }
      }
    } finally {
      this.userInputDraining = false;
      if (this.userInputQueue.length > 0 && this.takeover && this.enabled) {
        void this.drainUserInputQueue();
      }
    }
  }

  private ensureStreamer(): void {
    if (this.streamer) {
      return;
    }
    this.streamer = new DesktopFrameStreamer({
      intervalMs: this.idleIntervalMs,
      getTargetIntervalMs: () =>
        computeAdaptiveIntervalMs({
          idleIntervalMs: this.idleIntervalMs,
          activeIntervalMs: this.activeIntervalMs,
          takeover: this.takeover,
          activeUntil: this.streamActivityUntil,
          now: (this.options.now ?? (() => Date.now()))(),
        }),
      capture: (signal) => {
        const client = this.frameClient;
        if (!client) {
          throw new Error("投影连接未建立");
        }
        return client.callTool(
          "get_desktop_state",
          {
            display_only: DISPLAY_FRAME_ARGS.display_only,
            screenshot_format: "jpeg",
            screenshot_quality: 72,
            max_image_dimension: this.frameMaxDimension,
          },
          { signal, timeoutMs: 10_000 },
        );
      },
      onFrame: (frame) => {
        const prevKey = this.lastFrameGeometry
          ? `${this.lastFrameGeometry.screenWidth}x${this.lastFrameGeometry.screenHeight}`
          : "";
        const nextKey = `${frame.geometry.screenWidth}x${frame.geometry.screenHeight}`;
        this.lastFrameGeometry = frame.geometry;
        if (prevKey !== nextKey || !this.streamStateReady) {
          this.streamStateReady = true;
          this.emitPanelState(this.takeover ? "takeover" : "streaming", {
            message: this.takeover ? "手动接管中" : "实时画面",
          });
        }
        this.emitPanelEvent({
          type: "frame",
          image: frame.image,
          width: frame.width,
          height: frame.height,
          seq: frame.seq,
          mime: frame.mime,
        });
      },
      onError: (message) => {
        this.options.log(`[computer] 投影取帧失败：${message}`);
      },
      onFatalError: (message) => {
        void this.closeFrameClient();
        this.emitPanelState("error", { message, error: message });
      },
    });
  }

  private ensureFrameClient(): Promise<ComputerClient> {
    if (this.frameClient && this.frameClient.connected !== false) {
      return Promise.resolve(this.frameClient);
    }
    if (this.frameConnecting) {
      return this.frameConnecting;
    }
    this.frameConnecting = (async () => {
      const exePath = this.driverExePath ?? (await this.prepareDriver());
      if (!this.enabled || this.disposed) {
        throw new Error("电脑控制已关闭");
      }
      const factory = this.options.captureClientFactory ?? defaultComputerClientFactory;
      const client = factory({
        driverExePath: exePath,
        cwd: path.dirname(exePath),
        log: this.options.log,
      });
      try {
        await client.connect?.();
      } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
      }
      if (this.disposed || !this.enabled || !this.streamingActive) {
        await client.close().catch(() => undefined);
        throw new Error("电脑控制已关闭或投影已停止");
      }
      this.frameClient = client;
      this.emitChange();
      return client;
    })().finally(() => {
      this.frameConnecting = undefined;
    });
    return this.frameConnecting;
  }

  private async closeFrameClient(): Promise<void> {
    const client = this.frameClient;
    this.frameClient = undefined;
    if (client) {
      await client.close().catch(() => undefined);
    }
  }

  /** 观察类工具调用（只读，免授权与互斥锁，支持会话中止） */
  async observe(
    upstreamTool: string,
    args: Record<string, unknown>,
    ctx: ComputerCallContext,
  ): Promise<McpCallToolResult> {
    if (!this.enabled || this.disposed) {
      return errorResult("电脑控制未启用。");
    }
    if (!this.platformSupported) {
      return errorResult("当前版本仅支持 Windows 桌面控制。");
    }
    try {
      const result = await this.runOnClient(ctx.sessionId, ctx.signal, async (signal) => {
        const client = await this.ensureClient();
        if (signal.aborted || ctx.signal?.aborted) {
          const abortError = new Error("操作已中止");
          abortError.name = "AbortError";
          throw abortError;
        }
        return client.callTool(upstreamTool, args, {
          signal,
          ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        });
      });
      if (
        result.isError !== true &&
        (upstreamTool === "get_desktop_state" || upstreamTool === "get_window_state") &&
        args.display_only !== true
      ) {
        this.observationRequired = false;
        if (upstreamTool === "get_desktop_state") {
          const geometry = parseDesktopObservation(result).geometry;
          if (geometry) {
            this.lastModelShotGeometry = geometry;
          }
        }
      }
      return result;
    } catch (error) {
      if (isConnectionError(error)) {
        const current = this.client;
        if (current) {
          this.invalidateClient(current);
        }
      }
      this.lastError = errorMessage(error);
      this.emitChange();
      if (isAbortError(error) || ctx.signal?.aborted) {
        return errorResult("操作已中止。");
      }
      return errorResult(`读取桌面状态失败（${upstreamTool}）：${errorMessage(error)}`);
    }
  }

  /** 动作类工具调用：互斥锁 + 预算 + 会话级授权记录 + 绝不盲目重放 */
  async performAction(
    upstreamTool: string,
    args: Record<string, unknown>,
    ctx: ComputerCallContext,
  ): Promise<McpCallToolResult> {
    if (!this.enabled || this.disposed) {
      return errorResult("电脑控制未启用。");
    }
    if (!this.platformSupported) {
      return errorResult("当前版本仅支持 Windows 桌面控制。");
    }
    if (ctx.signal?.aborted) {
      return errorResult("本轮已停止，电脑动作未执行。");
    }
    if (this.takeover) {
      return errorResult("用户正在手动接管桌面，请停止桌面操作并等待用户交还，可先汇报当前进度。");
    }
    if (this.observationRequired) {
      return errorResult(
        "用户刚刚手动操作过桌面。请先调用 computer_screenshot 重新观察当前屏幕后再执行后续动作（本次动作未执行）。",
      );
    }
    if (!this.lock.tryAcquire(ctx.sessionId)) {
      return errorResult(
        "桌面当前正由另一个会话控制，请等待其完成或让用户手动停止。本次动作未执行。",
      );
    }
    this.lock.touch(ctx.sessionId);
    const budget = this.budget.consume(
      ctx.sessionId,
      ctx.turnKey ?? ctx.signal ?? ctx.sessionId,
      ctx.atomicUnits ?? 1,
    );
    if (!budget.ok) {
      this.lock.release(ctx.sessionId);
      return errorResult(budget.reason);
    }

    // 首次进入实际执行说明已通过权限审批（或处于 free 挡位），记录本会话电脑授权
    this.grants.grant(ctx.sessionId);
    const actionLabel = describeModelActionLabel(upstreamTool, args);
    const overlayPoint = computeActionOverlayPoint(
      args,
      this.lastModelShotGeometry,
      this.lastFrameGeometry,
    );
    this.activeModelActions += 1;
    this.noteStreamActivity();
    this.emitPanelEvent({
      type: "action",
      label: actionLabel,
      ...(overlayPoint ? { x: overlayPoint.x, y: overlayPoint.y } : {}),
      status: "start",
    });
    if (this.streamer?.running) {
      this.emitPanelState("streaming", { message: "AI 正在操作" });
    }
    try {
      const result = await this.runOnClient(ctx.sessionId, ctx.signal, async (signal) => {
        const client = await this.ensureClient();
        this.lock.touch(ctx.sessionId);
        if (signal.aborted || ctx.signal?.aborted) {
          const abortError = new Error("操作已中止");
          abortError.name = "AbortError";
          throw abortError;
        }
        return client.callTool(upstreamTool, args, {
          signal,
          ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        });
      });
      this.lock.touch(ctx.sessionId);
      this.grants.touch(ctx.sessionId);
      this.emitPanelEvent({
        type: "action",
        label: actionLabel,
        ...(overlayPoint ? { x: overlayPoint.x, y: overlayPoint.y } : {}),
        status: result.isError === true ? "error" : "done",
      });
      return result;
    } catch (error) {
      this.emitPanelEvent({
        type: "action",
        label: actionLabel,
        ...(overlayPoint ? { x: overlayPoint.x, y: overlayPoint.y } : {}),
        status: "error",
      });
      if (isConnectionError(error)) {
        const current = this.client;
        if (current) {
          this.invalidateClient(current);
        }
      }
      this.lastError = errorMessage(error);
      this.emitChange();
      if (isAbortError(error) || ctx.signal?.aborted) {
        this.lock.release(ctx.sessionId);
        return errorResult(
          "电脑动作已中止；动作可能已部分生效，结果未确认。请重新截图检查当前屏幕状态，不要直接重复点击。",
        );
      }
      return errorResult(
        `${upstreamTool} 执行失败：${errorMessage(error)}。动作可能已部分生效，结果未确认。请重新截图检查当前屏幕状态，不要直接重复点击。`,
      );
    } finally {
      this.activeModelActions -= 1;
      if (this.streamer?.running) {
        this.emitPanelState("streaming", {
          message: this.activeModelActions > 0 ? "AI 正在操作" : "实时画面",
        });
      }
      this.noteStreamActivity();
    }
  }

  /** 面板尺寸/DPR 变化时更新目标帧长边：让帧宽贴近画布物理像素（960–1920 自适应） */
  setProjectionViewport(cssWidth: number, cssHeight: number, dpr = 1): void {
    if (!Number.isFinite(cssWidth) || cssWidth <= 0) {
      return;
    }
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const screenW = this.lastFrameGeometry?.screenWidth ?? 1920;
    const screenH = this.lastFrameGeometry?.screenHeight ?? 1080;
    const safeHeight = Number.isFinite(cssHeight) && cssHeight > 0 ? cssHeight : cssWidth * (screenH / screenW);
    const drawnCssWidth = Math.min(cssWidth, safeHeight * (screenW / screenH));
    const nextCap = Math.min(1920, Math.max(960, Math.round(drawnCssWidth * safeDpr)));
    const changed = nextCap !== this.frameMaxDimension || cssWidth !== this.frameViewportWidth;
    this.frameMaxDimension = nextCap;
    this.frameViewportWidth = cssWidth;
    if (changed) {
      this.streamer?.kick();
    }
  }

  private noteStreamActivity(): void {
    this.streamActivityUntil = (this.options.now ?? (() => Date.now()))() + 3000;
    this.streamer?.kick();
  }
}
