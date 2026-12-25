import type { BrowserContext, Page } from "playwright-core";
import { InputDispatcher } from "./input";
import type {
  BrowserActionKind,
  BrowserActionStatus,
  BrowserPanelEvent,
  BrowserStatus,
} from "@native-agent/protocol";
import { PageScreencast } from "./screencast";
import {
  ACTION_TIMEOUT_MS,
  BrowserPageActions,
  DEFAULT_VIEWPORT,
  NAVIGATION_TIMEOUT_MS,
  type ActionPoint,
  type BrowserFindOptions,
  type BrowserScreenshot,
  type BrowserWaitOptions,
} from "./session-actions";
import { RefRegistry } from "./session-refs";
import { BrowserTabs, type BrowserTabInfo } from "./session-tabs";
import type { TakenSnapshot } from "./snapshot";
import {
  dialogHint,
  PageTelemetry,
  type ConsoleQueryOptions,
  type ConsoleQueryResult,
  type NetworkQueryOptions,
  type NetworkQueryResult,
  type PendingDialogInfo,
} from "./telemetry";

export type {
  ConsoleMessageEntry,
  ConsoleQueryOptions,
  ConsoleQueryResult,
  NetworkRequestEntry,
  NetworkQueryOptions,
  NetworkQueryResult,
  PendingDialogInfo,
} from "./telemetry";
export type { BrowserTabInfo } from "./session-tabs";
export type {
  ActionPoint,
  BrowserFindOptions,
  BrowserScreenshot,
  BrowserWaitOptions,
} from "./session-actions";

const MIN_VIEWPORT_WIDTH = 360;
const MAX_VIEWPORT_WIDTH = 1400;
const MIN_VIEWPORT_HEIGHT = 240;
const MAX_VIEWPORT_HEIGHT = 1000;
const SETTLE_MS = 150;
const FRAME_QUALITY = 55;

export interface BrowserSessionInit {
  id: string;
  context: BrowserContext;
  page: Page;
  emit: (event: BrowserPanelEvent) => void;
  log?: (line: string) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * 一个浏览器页面（标签页）的会话单元：
 * 负责会话生命周期、视口与连续画面、动作追踪与页面状态广播；
 * 标签页管理委托 BrowserTabs，页面动作与查询委托 BrowserPageActions，
 * ref 注册表为 RefRegistry，页面观测/对话框委托 PageTelemetry，人工输入注入委托 InputDispatcher。
 * 不依赖 Agent 会话。
 */
export class BrowserSession {
  readonly id: string;
  private readonly context: BrowserContext;
  private readonly emitEvent: (event: BrowserPanelEvent) => void;
  private readonly log?: (line: string) => void;
  private readonly telemetry: PageTelemetry;
  private readonly input: InputDispatcher;
  private readonly refs: RefRegistry;
  private readonly tabs: BrowserTabs;
  private readonly actions: BrowserPageActions;
  private readonly screencast: PageScreencast;
  private viewport: { width: number; height: number };
  private frameSeq = 0;
  private closed = false;

  constructor(init: BrowserSessionInit) {
    this.id = init.id;
    this.context = init.context;
    this.emitEvent = init.emit;
    if (init.log) {
      this.log = init.log;
    }
    const initialViewport = init.page.viewportSize();
    this.viewport = initialViewport
      ? { width: initialViewport.width, height: initialViewport.height }
      : { ...DEFAULT_VIEWPORT };
    this.refs = new RefRegistry();
    this.telemetry = new PageTelemetry({
      id: this.id,
      getActivePage: () => this.page,
      ...(init.log ? { log: init.log } : {}),
    });
    this.input = new InputDispatcher({
      id: this.id,
      getPage: () => this.page,
      isClosed: () => this.closed,
      ...(init.log ? { log: init.log } : {}),
    });
    this.tabs = new BrowserTabs(
      {
        isClosed: () => this.closed,
        createPage: () => this.context.newPage(),
        setupPage: (page) => this.setupPage(page),
        onActivatePage: (page, changed, announce) =>
          this.handleActivatePage(page, changed, announce),
        removePendingDialog: (page) => this.telemetry.removePendingDialog(page),
        removePageState: (page) => this.telemetry.removePage(page),
        emitAction: (kind, label, status, point) => this.emitAction(kind, label, status, point),
        getInfo: () => this.getInfo(),
        log: (message) => this.log?.(`[browser:${this.id}] ${message}`),
      },
      init.page,
    );
    this.actions = new BrowserPageActions({
      telemetry: this.telemetry,
      refs: this.refs,
      activePage: () => this.page,
      isClosed: () => this.closed,
      assertNoPendingDialog: () => this.assertNoPendingDialog(),
      trackAction: (kind, label, point, work) => this.trackAction(kind, label, point, work),
    });
    this.screencast = new PageScreencast(init.context, init.page, {
      emitFrame: (frame) => {
        this.emitEvent({
          type: "frame",
          image: frame.image,
          width: frame.width,
          height: frame.height,
          seq: frame.seq,
        });
      },
      nextSeq: () => {
        this.frameSeq += 1;
        return this.frameSeq;
      },
      ...(init.log ? { log: init.log } : {}),
    });
    this.setupPage(init.page);
    this.context.on("page", (page) => {
      this.tabs.handleContextPage(page);
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async initialize(): Promise<void> {
    await this.publishPageState("running");
  }

  async setStreamingActive(active: boolean): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.screencast.setActive(active);
  }

  /** 跟随投影容器尺寸调整当前浏览器视口，触发页面响应式重排 */
  async setViewportSize(width: number, height: number): Promise<void> {
    if (this.closed) {
      return;
    }
    const target = this.clampViewport(width, height);
    this.viewport = target;
    const current = this.page.viewportSize();
    if (current && current.width === target.width && current.height === target.height) {
      return;
    }
    try {
      await this.page.setViewportSize(target);
      if (!this.screencast.isRunning) {
        await this.page.waitForTimeout(80).catch(() => undefined);
        await this.emitFrame();
      }
    } catch (error) {
      this.log?.(`[browser:${this.id}] 调整视口失败：${errorMessage(error)}`);
    }
  }

  hasPendingDialog(): boolean {
    return this.telemetry.hasPendingDialog(this.page);
  }

  getPendingDialogInfo(): PendingDialogInfo | undefined {
    return this.telemetry.getPendingDialogInfo(this.page);
  }

  async getInfo(): Promise<{ url: string; title: string }> {
    if (this.closed) {
      return { url: "", title: "" };
    }
    const url = this.page.url();
    const title = await this.page.title().catch(() => "");
    return { url, title };
  }

  /** 打开新的 http/https 页面并返回页面快照 */
  navigate(rawUrl: string): Promise<TakenSnapshot> {
    return this.actions.navigate(rawUrl);
  }

  /** 读取当前页面页面结构快照并重建 ref 映射 */
  snapshot(): Promise<TakenSnapshot> {
    return this.actions.snapshot();
  }

  /** 按关键词或正则查找当前页面结构，返回匹配节点并重建 ref */
  find(text: string, options: BrowserFindOptions = {}): Promise<TakenSnapshot> {
    return this.actions.find(text, options);
  }

  click(ref: string): Promise<{ url: string }> {
    return this.actions.click(ref);
  }

  type(ref: string, text: string, submit: boolean): Promise<{ url: string }> {
    return this.actions.type(ref, text, submit);
  }

  selectOption(ref: string, values: string[]): Promise<{ url: string }> {
    return this.actions.selectOption(ref, values);
  }

  pressKey(key: string): Promise<{ url: string }> {
    return this.actions.pressKey(key);
  }

  waitFor(options: BrowserWaitOptions): Promise<{ url: string; title: string }> {
    return this.actions.waitFor(options);
  }

  takeScreenshot(fullPage: boolean): Promise<BrowserScreenshot> {
    return this.actions.takeScreenshot(fullPage);
  }

  back(): Promise<{ url: string }> {
    return this.actions.back();
  }

  goForward(): Promise<{ url: string }> {
    return this.actions.goForward();
  }

  reload(): Promise<{ url: string }> {
    return this.actions.reload();
  }

  /** 人工接管：鼠标按下/抬起/移动（坐标相对页面视口 CSS 像素） */
  inputMouse(
    action: "move" | "down" | "up",
    x: number,
    y: number,
    button: "left" | "middle" | "right" = "left",
    clickCount = 1,
  ): void {
    this.input.mouse(action, x, y, button, clickCount);
  }

  inputWheel(deltaX: number, deltaY: number, x: number, y: number): void {
    this.input.wheel(deltaX, deltaY, x, y);
  }

  inputKey(key: string, modifiers: string[] = []): void {
    this.input.key(key, modifiers);
  }

  inputText(text: string): void {
    this.input.text(text);
  }

  getTabs(): Promise<BrowserTabInfo[]> {
    return this.tabs.getTabs();
  }

  newTab(): Promise<BrowserTabInfo[]> {
    return this.tabs.newTab();
  }

  selectTab(index: number): Promise<BrowserTabInfo[]> {
    return this.tabs.selectTab(index);
  }

  closeTab(index?: number): Promise<BrowserTabInfo[]> {
    return this.tabs.closeTab(index);
  }

  getConsoleMessages(options: ConsoleQueryOptions = {}): ConsoleQueryResult {
    return this.actions.getConsoleMessages(options);
  }

  getNetworkRequests(options: NetworkQueryOptions = {}): NetworkQueryResult {
    return this.actions.getNetworkRequests(options);
  }

  handleDialog(
    action: "accept" | "dismiss",
    promptText?: string,
  ): Promise<{ info: PendingDialogInfo; url: string }> {
    return this.actions.handleDialog(action, promptText);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.refs.clear();
    this.telemetry.clearDialogs();
    await this.screencast.close().catch(() => undefined);
    try {
      await this.context.close();
    } catch (error) {
      this.log?.(`[browser:${this.id}] 关闭上下文失败：${errorMessage(error)}`);
    }
  }

  private get page(): Page {
    return this.tabs.activePage;
  }

  private setupPage(page: Page): void {
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    this.telemetry.attachPage(page);
    page.on("close", () => {
      void this.tabs.handlePageClosed(page);
    });
  }

  private async handleActivatePage(
    page: Page,
    changed: boolean,
    announce: boolean,
  ): Promise<void> {
    if (changed) {
      this.refs.clear();
    }
    await this.applyViewport(page);
    await this.screencast.switchPage(page).catch((error) => {
      this.log?.(`[browser:${this.id}] 切换连续画面失败：${errorMessage(error)}`);
    });
    await this.publishPageState("running");
    if (!this.screencast.isRunning) {
      await this.emitFrame();
    }
    if (announce && changed) {
      const info = await this.getInfo();
      this.emitAction(
        "tabs",
        `切换标签页：${truncate(info.title || info.url || "新标签页", 40)}`,
        "done",
        undefined,
      );
    }
  }

  private assertNoPendingDialog(): void {
    const info = this.telemetry.getPendingDialogInfo(this.page);
    if (info) {
      throw new Error(dialogHint(info));
    }
  }

  private clampViewport(width: number, height: number): { width: number; height: number } {
    const w = Number.isFinite(width) ? Math.round(width) : DEFAULT_VIEWPORT.width;
    const h = Number.isFinite(height) ? Math.round(height) : DEFAULT_VIEWPORT.height;
    return {
      width: Math.min(MAX_VIEWPORT_WIDTH, Math.max(MIN_VIEWPORT_WIDTH, w)),
      height: Math.min(MAX_VIEWPORT_HEIGHT, Math.max(MIN_VIEWPORT_HEIGHT, h)),
    };
  }

  private async applyViewport(page: Page): Promise<void> {
    if (page.isClosed()) {
      return;
    }
    const current = page.viewportSize();
    if (current && current.width === this.viewport.width && current.height === this.viewport.height) {
      return;
    }
    try {
      await page.setViewportSize(this.viewport);
    } catch (error) {
      this.log?.(`[browser:${this.id}] 应用视口尺寸失败：${errorMessage(error)}`);
    }
  }

  private async trackAction<T>(
    kind: BrowserActionKind,
    label: string,
    point: ActionPoint | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    this.emitAction(kind, label, "start", point);
    try {
      const result = await this.telemetry.raceWithDialog(work());
      await this.settle();
      await this.publishPageState("running");
      if (!this.screencast.isRunning) {
        await this.emitFrame();
      }
      this.emitAction(kind, label, "done", point);
      return result;
    } catch (error) {
      this.emitAction(kind, label, "error", point);
      const dialogInfo = this.getPendingDialogInfo();
      const message = dialogInfo ? dialogHint(dialogInfo) : errorMessage(error);
      await this.publishPageState("error", message).catch(() => undefined);
      throw new Error(message);
    }
  }

  private async settle(ms = SETTLE_MS): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.page.waitForTimeout(ms).catch(() => undefined);
  }

  private async publishPageState(status: BrowserStatus, error?: string): Promise<void> {
    if (this.closed) {
      return;
    }
    const info = await this.getInfo();
    this.emitEvent({
      type: "state",
      url: info.url,
      title: info.title,
      status,
      ...(error ? { error } : {}),
    });
  }

  private async emitFrame(): Promise<void> {
    if (this.closed) {
      return;
    }
    try {
      const buffer = await this.page.screenshot({
        type: "jpeg",
        quality: FRAME_QUALITY,
        timeout: 5000,
      });
      const viewport = this.page.viewportSize() ?? DEFAULT_VIEWPORT;
      this.frameSeq += 1;
      this.emitEvent({
        type: "frame",
        image: buffer.toString("base64"),
        width: viewport.width,
        height: viewport.height,
        seq: this.frameSeq,
      });
    } catch {
      // 帧推送失败不影响工具执行结果
    }
  }

  private emitAction(
    kind: BrowserActionKind,
    label: string,
    status: BrowserActionStatus,
    point?: ActionPoint,
  ): void {
    this.emitEvent({
      type: "action",
      kind,
      label,
      status,
      ...(point ? { x: point.x, y: point.y } : {}),
    });
  }
}
