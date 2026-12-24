import type { BrowserContext, CDPSession, Page } from "playwright-core";

export interface ScreencastFramePayload {
  /** 原始 base64 JPEG（不含 data: 前缀） */
  image: string;
  width: number;
  height: number;
  seq: number;
}

export interface PageScreencastOptions {
  emitFrame: (frame: ScreencastFramePayload) => void;
  nextSeq: () => number;
  log?: (line: string) => void;
  /** 最高帧率，默认 25fps */
  maxFps?: number;
}

const DEFAULT_MAX_FPS = 25;
const SCREENCAST_QUALITY = 55;
const MAX_WIDTH = 1400;
const MAX_HEIGHT = 1000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 基于 CDP Page.startScreencast 的连续画面采集（低延迟模式）：
 * - 收到帧后立即 ack CDP，不让全链路 ack 拖慢下一帧；
 * - 按 maxFps 限速，低于间隔的帧直接丢弃；
 * - 始终追求最新帧，旧的未绘制帧由 Webview latest-wins 丢弃。
 */
export class PageScreencast {
  private cdp?: CDPSession;
  private currentPage: Page;
  private desired = false;
  private running = false;
  private lastEmitAt = 0;
  private starting?: Promise<void>;
  private readonly maxFps: number;

  constructor(
    private readonly context: BrowserContext,
    page: Page,
    private readonly options: PageScreencastOptions,
  ) {
    this.currentPage = page;
    this.maxFps = Math.max(1, options.maxFps ?? DEFAULT_MAX_FPS);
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
    const cdp = this.cdp;
    if (!this.running || !this.desired) {
      void this.sendAck(cdp, event.sessionId);
      return;
    }
    const now = Date.now();
    const minInterval = Math.floor(1000 / this.maxFps);
    if (now - this.lastEmitAt < minInterval) {
      void this.sendAck(cdp, event.sessionId);
      return;
    }
    if (!cdp) {
      return;
    }
    const viewport = this.currentPage.viewportSize() ?? { width: MAX_WIDTH, height: MAX_HEIGHT };
    const width = event.metadata?.deviceWidth || viewport.width;
    const height = event.metadata?.deviceHeight || viewport.height;
    this.lastEmitAt = now;
    const seq = this.options.nextSeq();
    // 立即确认当前帧，让 CDP 可以尽快发送下一帧；旧帧由 Webview latest-wins 丢弃
    void this.sendAck(cdp, event.sessionId);
    this.options.emitFrame({
      image: event.data,
      width,
      height,
      seq,
    });
  };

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
