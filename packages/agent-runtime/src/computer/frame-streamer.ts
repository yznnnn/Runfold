import type { McpCallToolResult } from "../mcp/stdio-client.ts";
import {
  parseDesktopObservation,
  type DesktopFrameGeometry,
} from "./coordinates.ts";

export const DISPLAY_FRAME_ARGS = {
  display_only: true,
  screenshot_format: "jpeg",
  screenshot_quality: 60,
  max_image_dimension: 1400,
} as const;

export interface DesktopStreamFrame {
  image: string;
  mime: string;
  width: number;
  height: number;
  seq: number;
  geometry: DesktopFrameGeometry;
}

export interface DesktopFrameStreamerOptions {
  capture: (signal: AbortSignal) => Promise<McpCallToolResult>;
  onFrame: (frame: DesktopStreamFrame) => void;
  onError?: (message: string) => void;
  /** 连续失败达到阈值后停止循环并触发 onFatalError（避免锁屏/黑屏疯狂重试） */
  onFatalError?: (message: string) => void;
  /** 默认目标最小帧间隔（空闲档），默认 200ms（5fps） */
  intervalMs?: number;
  /** 动态目标间隔（自适应帧率：活跃期用更短间隔跑满闭环） */
  getTargetIntervalMs?: () => number;
  maxConsecutiveErrors?: number;
  now?: () => number;
}

/** 自适应间隔计算：活跃（接管中或近期有交互/模型动作）时用短间隔走闭环，空闲回落空闲间隔 */
export function computeAdaptiveIntervalMs(options: {
  idleIntervalMs: number;
  activeIntervalMs: number;
  takeover: boolean;
  activeUntil: number;
  now: number;
}): number {
  return options.takeover || options.now < options.activeUntil
    ? options.activeIntervalMs
    : options.idleIntervalMs;
}

function sleep(ms: number, signal: AbortSignal, registerWake: (fn: (() => void) | undefined) => void): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      registerWake(undefined);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    registerWake(finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** 桌面投影帧推流器：串行 latest-wins 取帧、限帧、动作后即时补帧、可中止 */
export class DesktopFrameStreamer {
  private runningFlag = false;
  private controller?: AbortController;
  private loopPromise?: Promise<void>;
  private wake?: () => void;
  private seq = 0;
  private consecutiveErrors = 0;
  private readonly intervalMs: number;
  private readonly maxConsecutiveErrors: number;
  private readonly now: () => number;

  constructor(private readonly options: DesktopFrameStreamerOptions) {
    this.intervalMs = options.intervalMs ?? 200;
    this.maxConsecutiveErrors = options.maxConsecutiveErrors ?? 5;
    this.now = options.now ?? (() => Date.now());
  }

  get running(): boolean {
    return this.runningFlag;
  }

  get nextSeq(): number {
    return this.seq + 1;
  }

  start(): void {
    if (this.runningFlag) {
      return;
    }
    this.runningFlag = true;
    this.consecutiveErrors = 0;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.loopPromise = this.runLoop(signal).finally(() => {
      this.loopPromise = undefined;
    });
  }

  stop(): void {
    this.runningFlag = false;
    this.wake?.();
    this.controller?.abort();
    this.controller = undefined;
  }

  /** 模型动作完成后立即补一帧（若当前正等待间隔则立即唤醒） */
  kick(): void {
    if (!this.runningFlag) {
      return;
    }
    this.wake?.();
  }

  async whenIdle(): Promise<void> {
    await this.loopPromise;
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    while (this.runningFlag && !signal.aborted) {
      const startedAt = this.now();
      try {
        const result = await this.options.capture(signal);
        if (!this.runningFlag || signal.aborted) {
          break;
        }
        const parsed = parseDesktopObservation(result);
        if (result.isError === true || !parsed.imageBase64 || !parsed.geometry) {
          throw new Error(parsed.imageBase64 ? "驱动未返回有效几何信息" : "驱动返回了不可读的桌面图像");
        }
        this.consecutiveErrors = 0;
        const { geometry, imageBase64, mime } = parsed;
        this.seq += 1;
        this.options.onFrame({
          image: imageBase64!,
          mime: mime || "image/jpeg",
          width: geometry.imageWidth,
          height: geometry.imageHeight,
          seq: this.seq,
          geometry,
        });
      } catch (error) {
        if (!this.runningFlag || signal.aborted) {
          break;
        }
        this.consecutiveErrors += 1;
        const message = error instanceof Error ? error.message : String(error);
        this.options.onError?.(message);
        if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
          this.runningFlag = false;
          this.options.onFatalError?.(
            `连续 ${this.consecutiveErrors} 次取帧失败（桌面可能已锁屏、远程桌面最小化或断开）：${message}`,
          );
          break;
        }
      }
      const elapsed = this.now() - startedAt;
      const targetInterval = this.options.getTargetIntervalMs?.() ?? this.intervalMs;
      await sleep(Math.max(0, targetInterval - elapsed), signal, (fn) => {
        this.wake = fn;
      });
    }
  }
}
