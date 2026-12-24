import type { BrowserContext, CDPSession, Page } from "playwright-core";

export interface ScreencastFramePayload {
  dataUrl: string;
  width: number;
  height: number;
  seq: number;
}

export interface PageScreencastOptions {
  emitFrame: (frame: ScreencastFramePayload) => void;
  nextSeq: () => number;
  log?: (line: string) => void;
  /** 最高帧率，默认 10fps */
  maxFps?: number;
  /** 等待前端 ack 的最长时间，超时后主动确认避免 CDP 卡死 */
  ackTimeoutMs?: number;
}

interface PendingFrame {
  seq: number;
  cdpSessionId: number;
  cdp: CDPSession;
  timer: NodeJS.Timeout;
}

const DEFAULT_MAX_FPS = 10;
const DEFAULT_ACK_TIMEOUT_MS = 1200;
const SCREENCAST_QUALITY = 60;
const MAX_WIDTH = 1280;
const MAX_HEIGHT = 720;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 基于 CDP Page.startScreencast 的连续画面采集：
 * - 一帧未确认前不再接收下一帧，实现背压；
 * - 超时未收到前端 ack 时自动确认，避免画面卡死；
 * - 按 maxFps 限速，低帧率下丢弃多余帧。
 */
export class PageScreencast {
  private cdp?: CDPSession;
  private currentPage: Page;
  private desired = false;
  private running = false;
  private pending?: PendingFrame;
  private lastEmitAt = 0;
  private starting?: Promise<void>;
  private readonly maxFps: number;
  private readonly ackTimeoutMs: number;

  constructor(
    private readonly context: BrowserContext,
    page: Page,
    private readonly options: PageScreencastOptions,
  ) {
    this.currentPage = page;
    this.maxFps = Math.max(1, options.maxFps ?? DEFAULT_MAX_FPS);
    this.ackTimeoutMs = Math.max(200, options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS);
  }

  get isRunning(): boolean {
    return this.running;
  }

  async setActive(active: boolean): Promise<void> {
    this.desired = active;
    if (active) {
      await this.start();
    } else {
      await this.stop();
    }
  }

  async switchPage(page: Page): Promise<void> {
    const wantActive = this.desired;
    await this.stop();
    await this.detach();
    this.currentPage = page;
    this.lastEmitAt = 0;
    this.desired = wantActive;
    if (wantActive) {
      await this.start();
    }
  }

  ack(seq: number): void {
    if (this.pending && this.pending.seq === seq) {
      this.releasePending();
    }
  }

  async close(): Promise<void> {
    this.desired = false;
    await this.stop();
    await this.detach();
  }

  private async start(): Promise<void> {
    if (this.running || !this.desired) {
      return;
    }
    if (this.starting) {
      await this.starting;
      return;
    }
    this.starting = this.startInternal().finally(() => {
      this.starting = undefined;
    });
    await this.starting;
  }

  private async startInternal(): Promise<void> {
    if (this.running || !this.desired) {
      return;
    }
    if (this.currentPage.isClosed()) {
      return;
    }
    try {
      if (!this.cdp) {
        this.cdp = await this.context.newCDPSession(this.currentPage);
        this.cdp.on("Page.screencastFrame", this.handleFrame);
      }
      await this.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: SCREENCAST_QUALITY,
        maxWidth: MAX_WIDTH,
        maxHeight: MAX_HEIGHT,
        everyNthFrame: 1,
      });
      this.running = true;
    } catch (error) {
      this.options.log?.(`[browser] 启动连续画面失败：${errorMessage(error)}`);
      this.running = false;
    }
    if (!this.desired && this.running) {
      await this.stop();
    }
  }

  private async stop(): Promise<void> {
    this.releasePending();
    if (this.cdp && this.running) {
      try {
        await this.cdp.send("Page.stopScreencast");
      } catch {
        // 页面可能已关闭
      }
    }
    this.running = false;
  }

  private async detach(): Promise<void> {
    const cdp = this.cdp;
    this.cdp = undefined;
    if (!cdp) {
      return;
    }
    cdp.off("Page.screencastFrame", this.handleFrame);
    try {
      await cdp.detach();
    } catch {
      // CDP 会话可能已随页面关闭而断开
    }
  }

  private handleFrame = (event: {
    data: string;
    metadata?: {
      deviceWidth?: number;
      deviceHeight?: number;
    };
    sessionId: number;
  }): void => {
    if (!this.running || !this.desired) {
      void this.sendAck(this.cdp, event.sessionId);
      return;
    }
    if (this.pending) {
      // 上一帧尚未确认，丢弃新帧避免堆积
      void this.sendAck(this.cdp, event.sessionId);
      return;
    }
    const now = Date.now();
    const minInterval = Math.floor(1000 / this.maxFps);
    if (now - this.lastEmitAt < minInterval) {
      void this.sendAck(this.cdp, event.sessionId);
      return;
    }
    const viewport = this.currentPage.viewportSize() ?? { width: MAX_WIDTH, height: MAX_HEIGHT };
    const width = event.metadata?.deviceWidth || viewport.width;
    const height = event.metadata?.deviceHeight || viewport.height;
    const cdp = this.cdp;
    if (!cdp) {
      return;
    }
    this.lastEmitAt = now;
    const seq = this.options.nextSeq();
    const timer = setTimeout(() => {
      this.ack(seq);
    }, this.ackTimeoutMs);
    timer.unref?.();
    // 先登记 pending 再派发帧：前端/面板可能同步回 ack
    this.pending = { seq, cdpSessionId: event.sessionId, cdp, timer };
    this.options.emitFrame({
      dataUrl: `data:image/jpeg;base64,${event.data}`,
      width,
      height,
      seq,
    });
  };

  private releasePending(): void {
    const pending = this.pending;
    if (!pending) {
      return;
    }
    this.pending = undefined;
    clearTimeout(pending.timer);
    void this.sendAck(pending.cdp, pending.cdpSessionId);
  }

  private async sendAck(cdp: CDPSession | undefined, cdpSessionId: number): Promise<void> {
    if (!cdp) {
      return;
    }
    try {
      await cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId });
    } catch {
      // 忽略已关闭会话的确认失败
    }
  }
}
