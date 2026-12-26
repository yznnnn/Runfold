import type { BrowserContext, CDPSession, Page } from "playwright-core";

export interface ScreencastFramePayload {
  /** 原始 base64 JPEG（不含 data: 前缀） */
  image: string;
  width: number;
  height: number;
  seq: number;
}

export interface CapturedImage {
  /** 原始 base64 图像（不含 data: 前缀） */
  image: string;
  mime: string;
}

export interface PageScreencastOptions {
  emitFrame: (frame: ScreencastFramePayload) => void;
  nextSeq: () => number;
  log?: (line: string) => void;
  /** 最高帧率，默认 10fps（旁观观看够用，显著降低带宽与 CPU） */
  maxFps?: number;
}

const DEFAULT_MAX_FPS = 10;
const SCREENCAST_QUALITY = 60;
/** 持续动画时源头抽帧：每 N 个合成帧只推送 1 帧，降低无头浏览器编码与 CDP 传输开销 */
const THROTTLED_EVERY_NTH_FRAME = 3;
/** 原始帧间隔低于该值（约 22fps 以上）且连续多帧才启用抽帧，避免低帧率页面抽帧后误判静止 */
const FAST_FRAME_INTERVAL_MS = 45;
const FAST_FRAMES_TO_THROTTLE = 6;
/** 帧间隔容忍系数：抽帧后节奏略快于 1/maxFps 时仍可正常输出，避免卡成整数倍间隔导致帧率折半 */
const FRAME_RATE_TOLERANCE = 0.85;
const KEYFRAME_FALLBACK_QUALITY = 88;
/** captureScreenshot 自身会触发一次重绘，丢弃紧随其后的推流帧，避免「关键帧 → 重绘 → 关键帧」死循环 */
const CAPTURE_FRAME_SUPPRESS_MS = 80;
/** 静止关键帧物理像素上限：高分屏大窗口下避免 WebP 编码过慢、拖长「停下后变清晰」的等待 */
const MAX_KEYFRAME_WIDTH = 2240;
const MAX_KEYFRAME_HEIGHT = 1600;
const MAX_WIDTH = 1400;
const MAX_HEIGHT = 1000;
const MIN_DSF = 1;
const MAX_DSF = 2;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 基于 CDP Page.startScreencast 的连续画面采集（旁观者模式）：
 * - 持续动画时以 everyNthFrame 在源头抽帧，静止/动作后恢复逐帧推送，避免无头浏览器按刷新率空转，也保证稀疏更新不丢；
 * - 收到帧后立即 ack CDP，按 maxFps 限速（带少量容忍），不让 ack 拖慢下一帧；
 * - 始终追求最新帧，旧的未绘制帧由 Webview latest-wins 丢弃；
 * - 通过 Emulation.setDeviceMetricsOverride 对齐容器 DPR，使高清关键帧按物理像素输出。
 */
export class PageScreencast {
  private cdp?: CDPSession;
  private currentPage: Page;
  private desired = false;
  private running = false;
  private lastEmitAt = 0;
  private starting?: Promise<void>;
  private readonly maxFps: number;
  private deviceScaleFactor = MIN_DSF;
  private appliedMetricsKey = "";
  private suppressFramesUntil = 0;
  private everyNthFrame = 1;
  private appliedEveryNthFrame = 1;
  private switching?: Promise<void>;
  private lastRawFrameAt = 0;
  private rawIntervalMs = 0;
  private fastRawFrames = 0;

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

  get scaleFactor(): number {
    return this.deviceScaleFactor;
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

  /** 更新用于渲染/截图的设备像素比；已有 CDP 会话时立即生效，否则在下次建立会话时生效 */
  async setDeviceScaleFactor(scaleFactor: number): Promise<void> {
    const next = Math.min(MAX_DSF, Math.max(MIN_DSF, Number.isFinite(scaleFactor) ? scaleFactor : MIN_DSF));
    if (next === this.deviceScaleFactor) {
      return;
    }
    this.deviceScaleFactor = next;
    await this.syncDeviceMetrics().catch((error) => {
      this.options.log?.(`[browser] 同步设备像素比失败：${errorMessage(error)}`);
    });
  }

  /** 视口变化后重新应用设备像素比（Playwright 的 setViewportSize 可能覆盖 Emulation 设置） */
  async syncDeviceMetrics(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || this.currentPage.isClosed()) {
      return;
    }
    const viewport = this.currentPage.viewportSize();
    if (!viewport) {
      return;
    }
    const dsf = Math.min(MAX_DSF, Math.max(MIN_DSF, this.deviceScaleFactor));
    const key = `${viewport.width}x${viewport.height}@${dsf}`;
    if (key === this.appliedMetricsKey) {
      return;
    }
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: dsf,
        mobile: false,
      });
      this.appliedMetricsKey = key;
    } catch (error) {
      this.options.log?.(`[browser] 应用设备像素比失败：${errorMessage(error)}`);
    }
  }

  /**
   * 采集一张当前页面的高清静态帧（优先 WebP，失败回退高画质 JPEG）：
   * 用于画面静止后的关键帧（paint-over）与推流未开启时的一次性截图。
   * 输出按 deviceScaleFactor 放大到物理像素，供 Webview 1:1 绘制；
   * 编码开启 optimizeForSpeed 缩短等待，超出物理像素上限时用 clip 等比封顶。
   */
  async captureKeyframe(quality: number): Promise<CapturedImage | null> {
    if (this.currentPage.isClosed()) {
      return null;
    }
    const cdp = await this.ensureCdp();
    if (!cdp) {
      return null;
    }
    await this.syncDeviceMetrics();
    const clip = await this.keyframeClip();
    const shared = {
      optimizeForSpeed: true,
      ...(clip ? { clip } : {}),
    };
    try {
      try {
        const result = await cdp.send("Page.captureScreenshot", {
          format: "webp",
          quality,
          ...shared,
        });
        return { image: result.data, mime: "image/webp" };
      } catch {
        // WebP 不被支持时回退 JPEG
      }
      try {
        const result = await cdp.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: Math.min(100, KEYFRAME_FALLBACK_QUALITY),
          ...shared,
        });
        return { image: result.data, mime: "image/jpeg" };
      } catch (error) {
        this.options.log?.(`[browser] 采集关键帧失败：${errorMessage(error)}`);
        return null;
      }
    } finally {
      this.suppressFramesUntil = Date.now() + CAPTURE_FRAME_SUPPRESS_MS;
    }
  }

  /**
   * 关键帧超出物理像素上限时返回截取当前视口的 clip（页面坐标 + 滚动偏移）；
   * clip.scale 与 deviceScaleFactor 相乘，按比例封顶到 MAX_KEYFRAME_*。
   */
  private async keyframeClip(): Promise<
    { x: number; y: number; width: number; height: number; scale: number } | undefined
  > {
    const viewport = this.currentPage.viewportSize();
    if (!viewport) {
      return undefined;
    }
    const dsf = Math.min(MAX_DSF, Math.max(MIN_DSF, this.deviceScaleFactor));
    const scale = Math.min(
      MAX_KEYFRAME_WIDTH / (viewport.width * dsf),
      MAX_KEYFRAME_HEIGHT / (viewport.height * dsf),
    );
    if (scale >= 1) {
      return undefined;
    }
    try {
      const scroll = await this.currentPage.evaluate(() => ({
        x: window.scrollX,
        y: window.scrollY,
      }));
      // CDP 的 clip 使用页面坐标，需要叠加滚动偏移才能截取当前视口
      return {
        x: scroll.x,
        y: scroll.y,
        width: viewport.width,
        height: viewport.height,
        scale,
      };
    } catch {
      return undefined;
    }
  }

  private async ensureCdp(): Promise<CDPSession | undefined> {
    if (this.cdp) {
      return this.cdp;
    }
    if (this.currentPage.isClosed()) {
      return undefined;
    }
    try {
      const cdp = await this.context.newCDPSession(this.currentPage);
      cdp.on("Page.screencastFrame", this.handleFrame);
      this.cdp = cdp;
      this.appliedMetricsKey = "";
      await this.syncDeviceMetrics();
      return cdp;
    } catch (error) {
      this.options.log?.(`[browser] 创建 CDP 会话失败：${errorMessage(error)}`);
      return undefined;
    }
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
      const cdp = await this.ensureCdp();
      if (!cdp) {
        this.running = false;
        return;
      }
      await this.syncDeviceMetrics();
      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: SCREENCAST_QUALITY,
        maxWidth: MAX_WIDTH,
        maxHeight: MAX_HEIGHT,
        everyNthFrame: this.everyNthFrame,
      });
      this.running = true;
      this.appliedEveryNthFrame = this.everyNthFrame;
    } catch (error) {
      this.options.log?.(`[browser] 启动连续画面失败：${errorMessage(error)}`);
      this.running = false;
    }
    if (!this.desired && this.running) {
      await this.stop();
    }
  }

  private async stop(): Promise<void> {
    if (this.switching) {
      await this.switching.catch(() => undefined);
    }
    if (this.cdp && this.running) {
      try {
        await this.cdp.send("Page.stopScreencast");
      } catch {
        // 页面可能已关闭
      }
    }
    this.running = false;
    this.everyNthFrame = 1;
    this.appliedEveryNthFrame = 1;
    this.lastRawFrameAt = 0;
    this.rawIntervalMs = 0;
    this.fastRawFrames = 0;
  }

  private async detach(): Promise<void> {
    const cdp = this.cdp;
    this.cdp = undefined;
    this.appliedMetricsKey = "";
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

  /**
   * 动态调整源头抽帧档位：持续动画时抽帧降负载；
   * 画面静止或动作完成后必须恢复逐帧推送，否则稀疏的单词更新可能恰好落在被跳过的帧上。
   */
  async setSourceThrottled(throttled: boolean): Promise<void> {
    const next = throttled ? THROTTLED_EVERY_NTH_FRAME : 1;
    if (next === this.everyNthFrame) {
      return;
    }
    this.everyNthFrame = next;
    if (!this.running || !this.desired || !this.cdp) {
      return;
    }
    await this.syncEveryNthFrame().catch((error) => {
      this.options.log?.(`[browser] 切换推流抽帧失败：${errorMessage(error)}`);
    });
  }

  private async syncEveryNthFrame(): Promise<void> {
    if (this.switching) {
      await this.switching.catch(() => undefined);
    }
    if (this.appliedEveryNthFrame === this.everyNthFrame || !this.running || !this.desired) {
      return;
    }
    this.switching = this.restartScreencast().finally(() => {
      this.switching = undefined;
    });
    await this.switching;
  }

  /** CDP 不支持运行中修改 everyNthFrame，需要停止后按新档位重新开始 */
  private async restartScreencast(): Promise<void> {
    while (
      this.running &&
      this.desired &&
      this.cdp &&
      this.appliedEveryNthFrame !== this.everyNthFrame
    ) {
      const cdp = this.cdp;
      try {
        await cdp.send("Page.stopScreencast");
      } catch {
        // 忽略停止失败
      }
      if (!this.running || !this.desired || this.cdp !== cdp) {
        return;
      }
      try {
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: SCREENCAST_QUALITY,
          maxWidth: MAX_WIDTH,
          maxHeight: MAX_HEIGHT,
          everyNthFrame: this.everyNthFrame,
        });
        this.appliedEveryNthFrame = this.everyNthFrame;
      } catch (error) {
        this.options.log?.(`[browser] 切换推流抽帧失败：${errorMessage(error)}`);
        return;
      }
    }
  }

  /** 按原始帧到达节奏判断是否为持续动画，是则开启源头抽帧；低速/稀疏更新保持逐帧推送 */
  private trackSourceRate(now: number): void {
    const delta = now - this.lastRawFrameAt;
    this.lastRawFrameAt = now;
    if (delta <= 0 || delta > 500) {
      this.rawIntervalMs = 0;
      this.fastRawFrames = 0;
      return;
    }
    this.rawIntervalMs =
      this.rawIntervalMs === 0 ? delta : Math.round(this.rawIntervalMs * 0.7 + delta * 0.3);
    if (this.everyNthFrame !== 1 || this.switching) {
      this.fastRawFrames = 0;
      return;
    }
    if (this.rawIntervalMs <= FAST_FRAME_INTERVAL_MS) {
      this.fastRawFrames += 1;
      if (this.fastRawFrames >= FAST_FRAMES_TO_THROTTLE) {
        this.fastRawFrames = 0;
        void this.setSourceThrottled(true).catch(() => undefined);
      }
    } else {
      this.fastRawFrames = 0;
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
    this.trackSourceRate(now);
    if (now < this.suppressFramesUntil) {
      void this.sendAck(cdp, event.sessionId);
      return;
    }
    const minInterval = Math.floor(1000 / this.maxFps);
    if (now - this.lastEmitAt < minInterval * FRAME_RATE_TOLERANCE) {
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
