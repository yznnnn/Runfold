import type { Browser, BrowserContext } from "playwright-core";
import { browserMissingMessage, buildDesktopUserAgent, detectBrowser } from "./launcher";
import type { BrowserPanelEvent } from "@runfold/protocol";
import { isBlockedRequestUrl } from "./security";
import { BrowserSession } from "./session";
import {
  DEFAULT_VIEWPORT,
  fitViewportSize,
  normalizeDeviceScaleFactor,
  type ViewportSize,
} from "./viewport";

const IDLE_TIMEOUT_MS = 15 * 60 * 1000;

interface ViewportPreference extends ViewportSize {
  dpr: number;
}

interface SessionRecord {
  context: BrowserContext;
  session: BrowserSession;
  idleTimer?: NodeJS.Timeout;
}

export interface BrowserManagerOptions {
  log: (line: string) => void;
  onEvent: (sessionId: string, event: BrowserPanelEvent) => void;
}

export interface BrowserRuntimeInfo {
  available: boolean;
  browserName?: string;
  executablePath?: string;
  activeSessions: number;
  error?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveHostTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 管理共享的浏览器进程与按会话隔离的 BrowserContext。
 * 不感知 Agent 会话，只通过 sessionId 关联 BrowserSession 并转发投影事件。
 */
export class BrowserManager {
  private readonly options: BrowserManagerOptions;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly trustedSessions = new Set<string>();
  private readonly desiredStreaming = new Set<string>();
  private readonly desiredViewports = new Map<string, ViewportPreference>();
  private browser?: Browser;
  private browserName = "";
  private launchPromise?: Promise<Browser>;
  private disposed = false;

  constructor(options: BrowserManagerOptions) {
    this.options = options;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  isTrusted(sessionId: string): boolean {
    return this.trustedSessions.has(sessionId);
  }

  trust(sessionId: string): void {
    this.trustedSessions.add(sessionId);
  }

  forgetTrust(sessionId: string): void {
    this.trustedSessions.delete(sessionId);
  }

  describe(): BrowserRuntimeInfo {
    const detected = detectBrowser();
    return {
      available: Boolean(detected),
      ...(detected
        ? { browserName: detected.name, executablePath: detected.executablePath }
        : { error: browserMissingMessage() }),
      activeSessions: this.sessions.size,
    };
  }

  async getOrCreateSession(sessionId: string): Promise<BrowserSession> {
    if (this.disposed) {
      throw new Error("浏览器控制已关闭");
    }
    const existing = this.sessions.get(sessionId);
    if (existing && !existing.session.isClosed) {
      this.touch(sessionId);
      return existing.session;
    }
    if (existing) {
      this.clearIdleTimer(existing);
      this.sessions.delete(sessionId);
      await existing.session.close().catch(() => undefined);
    }

    const browser = await this.ensureBrowser();
    const preference = this.desiredViewports.get(sessionId);
    const viewport = preference
      ? { width: preference.width, height: preference.height }
      : DEFAULT_VIEWPORT;
    let context: BrowserContext | undefined;
    let record: SessionRecord | undefined;
    try {
      const timezoneId = resolveHostTimezone();
      context = await browser.newContext({
        viewport,
        acceptDownloads: false,
        locale: "zh-CN",
        userAgent: buildDesktopUserAgent(this.browserName || "Chromium", browser.version()),
        ...(timezoneId ? { timezoneId } : {}),
      });
      await context.route("**/*", async (route) => {
        try {
          if (isBlockedRequestUrl(route.request().url())) {
            await route.abort("blockedbyclient");
          } else {
            await route.continue();
          }
        } catch {
          // 请求可能已被页面取消或关闭，忽略拦截异常
        }
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.setDefaultNavigationTimeout(30000);
      const session = new BrowserSession({
        id: sessionId,
        context,
        page,
        emit: (event) => {
          this.options.onEvent(sessionId, event);
        },
        deviceScaleFactor: preference?.dpr ?? 1,
        log: this.options.log,
      });
      record = { context, session };
      this.sessions.set(sessionId, record);
      this.touch(sessionId);
      await session.initialize();
      if (this.desiredStreaming.has(sessionId)) {
        void session.setStreamingActive(true).catch((error) => {
          this.options.log(`[browser] 启动连续画面失败：${errorMessage(error)}`);
        });
      }
      this.options.log(`[browser] 创建会话 ${sessionId}`);
      return session;
    } catch (error) {
      if (record) {
        this.clearIdleTimer(record);
        if (this.sessions.get(sessionId) === record) {
          this.sessions.delete(sessionId);
        }
        await record.session.close().catch(() => undefined);
      } else if (context) {
        await context.close().catch(() => undefined);
      }
      throw new Error(`创建浏览器会话失败：${errorMessage(error)}`);
    }
  }

  getExistingSession(sessionId: string): BrowserSession | undefined {
    const record = this.sessions.get(sessionId);
    if (!record || record.session.isClosed) {
      return undefined;
    }
    this.touch(sessionId);
    return record.session;
  }

  /** 投影面板可见时开启连续画面，隐藏或关闭时暂停以节省资源 */
  setStreamingActive(sessionId: string, active: boolean): void {
    if (active) {
      this.desiredStreaming.add(sessionId);
    } else {
      this.desiredStreaming.delete(sessionId);
    }
    const record = this.sessions.get(sessionId);
    if (!record || record.session.isClosed) {
      return;
    }
    void record.session.setStreamingActive(active).catch((error) => {
      this.options.log(`[browser] 切换连续画面失败：${errorMessage(error)}`);
    });
  }

  /** 投影容器尺寸与 DPR 变化：记录期望视口并应用到当前活动页，实现页面自适应与高清帧对齐 */
  setViewport(sessionId: string, width: number, height: number, dpr?: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      return;
    }
    const fitted: ViewportPreference = {
      ...fitViewportSize(width, height),
      dpr: normalizeDeviceScaleFactor(dpr ?? this.desiredViewports.get(sessionId)?.dpr),
    };
    this.desiredViewports.set(sessionId, fitted);
    const record = this.sessions.get(sessionId);
    if (!record || record.session.isClosed) {
      return;
    }
    void record.session.setViewportSize(fitted.width, fitted.height, fitted.dpr).catch((error) => {
      this.options.log(`[browser] 调整视口失败：${errorMessage(error)}`);
    });
  }

  async closeSession(sessionId: string, reason: "closed" | "idle" = "closed"): Promise<void> {
    if (reason === "closed") {
      this.desiredStreaming.delete(sessionId);
      this.desiredViewports.delete(sessionId);
    }
    const record = this.sessions.get(sessionId);
    if (!record) {
      return;
    }
    this.clearIdleTimer(record);
    this.sessions.delete(sessionId);
    if (reason === "closed") {
      this.trustedSessions.delete(sessionId);
    }
    const info = await record.session.getInfo().catch(() => ({ url: "", title: "" }));
    await record.session.close();
    if (reason === "closed") {
      this.options.onEvent(sessionId, { type: "closed" });
    } else {
      this.options.onEvent(sessionId, {
        type: "state",
        url: info.url,
        title: info.title,
        status: "idle",
      });
    }
    this.options.log(`[browser] 关闭会话 ${sessionId}（${reason}）`);
  }

  async closeAll(reason: "closed" | "idle" = "closed"): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id, reason)));
    this.trustedSessions.clear();
    if (reason === "closed") {
      this.desiredStreaming.clear();
      this.desiredViewports.clear();
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    await this.closeAll("closed");
    const browser = this.browser;
    this.browser = undefined;
    if (browser) {
      await browser.close().catch((error) => {
        this.options.log(`[browser] 关闭浏览器进程失败：${errorMessage(error)}`);
      });
    }
    this.trustedSessions.clear();
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) {
      return this.browser;
    }
    if (!this.launchPromise) {
      this.launchPromise = this.launchBrowser().finally(() => {
        this.launchPromise = undefined;
      });
    }
    return this.launchPromise;
  }

  private async launchBrowser(): Promise<Browser> {
    const detected = detectBrowser();
    if (!detected) {
      throw new Error(browserMissingMessage());
    }
    this.options.log(`[browser] 启动 ${detected.name}：${detected.executablePath}`);
    const args = ["--disable-blink-features=AutomationControlled"];
    if (
      process.platform === "linux" &&
      typeof process.getuid === "function" &&
      process.getuid() === 0
    ) {
      args.push("--no-sandbox");
    }
    try {
      // playwright-core 延迟加载：避免扩展宿主在模块加载期访问 navigator 触发兼容报错
      const { chromium } = await import("playwright-core");
      const browser = await chromium.launch({
        executablePath: detected.executablePath,
        headless: true,
        timeout: 30000,
        args,
      });
      this.browserName = detected.name;
      browser.on("disconnected", () => {
        this.handleDisconnected(browser);
      });
      this.browser = browser;
      return browser;
    } catch (error) {
      throw new Error(`启动浏览器失败：${errorMessage(error)}`);
    }
  }

  private handleDisconnected(browser: Browser): void {
    if (this.browser === browser) {
      this.browser = undefined;
    }
    if (this.disposed) {
      return;
    }
    this.options.log("[browser] 浏览器进程已断开");
    for (const [sessionId, record] of this.sessions) {
      this.clearIdleTimer(record);
      this.sessions.delete(sessionId);
      void record.session.close().catch(() => undefined);
      this.options.onEvent(sessionId, {
        type: "state",
        url: "",
        title: "",
        status: "error",
        error: "浏览器进程已退出，下次操作会自动重启",
      });
    }
  }

  private touch(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return;
    }
    this.clearIdleTimer(record);
    record.idleTimer = setTimeout(() => {
      void this.closeSession(sessionId, "idle");
    }, IDLE_TIMEOUT_MS);
    record.idleTimer.unref?.();
  }

  private clearIdleTimer(record: SessionRecord): void {
    if (record.idleTimer) {
      clearTimeout(record.idleTimer);
      record.idleTimer = undefined;
    }
  }
}
