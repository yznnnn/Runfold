import type { BrowserContext, Locator, Page } from "playwright-core";
import { InputDispatcher } from "./input";
import type {
  BrowserActionKind,
  BrowserActionStatus,
  BrowserPanelEvent,
  BrowserStatus,
} from "./protocol";
import { PageScreencast } from "./screencast";
import { validateBrowserUrl } from "./security";
import { takePageSnapshot, type TakenSnapshot } from "./snapshot";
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

const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const MIN_VIEWPORT_WIDTH = 360;
const MAX_VIEWPORT_WIDTH = 1400;
const MIN_VIEWPORT_HEIGHT = 240;
const MAX_VIEWPORT_HEIGHT = 1000;
const ACTION_TIMEOUT_MS = 5000;
const NAVIGATION_TIMEOUT_MS = 30000;
const SETTLE_MS = 150;
const FRAME_QUALITY = 55;
const SCREENSHOT_QUALITY = 80;
const MIN_FIND_RESULTS = 1;
const MAX_FIND_RESULTS = 50;
const DEFAULT_FIND_RESULTS = 20;

export interface BrowserSessionInit {
  id: string;
  context: BrowserContext;
  page: Page;
  emit: (event: BrowserPanelEvent) => void;
  log?: (line: string) => void;
}

export interface ActionPoint {
  x: number;
  y: number;
}

export interface BrowserWaitOptions {
  text?: string;
  ref?: string;
  timeoutMs?: number;
}

export interface BrowserScreenshot {
  dataUrl: string;
  width: number;
  height: number;
}

export interface BrowserFindOptions {
  regex?: boolean;
  maxResults?: number;
}

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * 一个浏览器页面（标签页）的会话单元：
 * 负责多标签页、导航、快照/ref 注册、交互操作、连续画面与生命周期；
 * 页面观测/对话框委托 PageTelemetry，人工输入注入委托 InputDispatcher。
 * 不依赖 Agent 会话。
 */
export class BrowserSession {
  readonly id: string;
  private readonly context: BrowserContext;
  private readonly emitEvent: (event: BrowserPanelEvent) => void;
  private readonly log?: (line: string) => void;
  private readonly pages: Page[] = [];
  private readonly telemetry: PageTelemetry;
  private readonly input: InputDispatcher;
  private readonly refs = new Map<string, string>();
  private readonly closingPages = new Set<Page>();
  private readonly screencast: PageScreencast;
  private page: Page;
  private viewport: { width: number; height: number };
  private creatingPage = false;
  private frameSeq = 0;
  private closed = false;

  constructor(init: BrowserSessionInit) {
    this.id = init.id;
    this.context = init.context;
    this.emitEvent = init.emit;
    if (init.log) {
      this.log = init.log;
    }
    this.page = init.page;
    this.pages.push(init.page);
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
    const initialViewport = init.page.viewportSize();
    this.viewport = initialViewport
      ? { width: initialViewport.width, height: initialViewport.height }
      : { ...DEFAULT_VIEWPORT };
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
      this.handleContextPage(page);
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
  async navigate(rawUrl: string): Promise<TakenSnapshot> {
    const parsed = validateBrowserUrl(rawUrl);
    this.assertNoPendingDialog();
    const label = `打开：${truncate(parsed.href, 100)}`;
    return this.trackAction("navigate", label, undefined, async () => {
      this.clearRefs();
      await this.page.goto(parsed.href, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      this.clearRefs();
      await this.page.waitForTimeout(200);
      return this.snapshot();
    });
  }

  /** 读取当前页面页面结构快照并重建 ref 映射 */
  async snapshot(): Promise<TakenSnapshot> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    this.assertNoPendingDialog();
    const snapshot = await takePageSnapshot(this.page);
    this.replaceRefs(snapshot);
    return snapshot;
  }

  /** 按关键词或正则查找当前页面结构，返回匹配节点并重建 ref */
  async find(text: string, options: BrowserFindOptions = {}): Promise<TakenSnapshot> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    this.assertNoPendingDialog();
    const query = text.trim();
    if (!query) {
      throw new Error("查找关键词不能为空");
    }
    const maxResults = clampInt(
      options.maxResults,
      MIN_FIND_RESULTS,
      MAX_FIND_RESULTS,
      DEFAULT_FIND_RESULTS,
    );
    const snapshot = await takePageSnapshot(this.page, {
      find: {
        text: query,
        regex: options.regex === true,
        maxResults,
      },
    });
    this.replaceRefs(snapshot);
    return snapshot;
  }

  async click(ref: string): Promise<{ url: string }> {
    this.assertNoPendingDialog();
    const { locator, label } = await this.resolveRef(ref);
    const point = await this.elementCenter(locator);
    const urlBefore = this.page.url();
    return this.trackAction("click", `点击：${label || ref}`, point, async () => {
      await locator.click({ timeout: ACTION_TIMEOUT_MS });
      if (this.page.url() !== urlBefore) {
        this.clearRefs();
      }
      return { url: this.page.url() };
    });
  }

  async type(ref: string, text: string, submit: boolean): Promise<{ url: string }> {
    this.assertNoPendingDialog();
    const { locator, label } = await this.resolveRef(ref);
    const point = await this.elementCenter(locator);
    const urlBefore = this.page.url();
    return this.trackAction("type", `输入：${label || ref}`, point, async () => {
      await locator.fill(text, { timeout: ACTION_TIMEOUT_MS });
      if (submit) {
        await this.page.keyboard.press("Enter");
        await this.page.waitForTimeout(150);
        if (this.page.url() !== urlBefore) {
          this.clearRefs();
        }
      }
      return { url: this.page.url() };
    });
  }

  async selectOption(ref: string, values: string[]): Promise<{ url: string }> {
    this.assertNoPendingDialog();
    const { locator, label } = await this.resolveRef(ref);
    const point = await this.elementCenter(locator);
    return this.trackAction("select", `选择：${label || ref}`, point, async () => {
      await locator.selectOption(values, { timeout: ACTION_TIMEOUT_MS });
      return { url: this.page.url() };
    });
  }

  async pressKey(key: string): Promise<{ url: string }> {
    this.assertNoPendingDialog();
    const urlBefore = this.page.url();
    return this.trackAction("press", `按键：${truncate(key, 40)}`, undefined, async () => {
      await this.page.keyboard.press(key);
      await this.page.waitForTimeout(150);
      if (this.page.url() !== urlBefore) {
        this.clearRefs();
      }
      return { url: this.page.url() };
    });
  }

  async waitFor(options: BrowserWaitOptions): Promise<{ url: string; title: string }> {
    this.assertNoPendingDialog();
    const timeout = clampInt(options.timeoutMs, 500, 30000, 5000);
    const text = options.text?.trim();
    const ref = options.ref?.trim();
    if (!text && !ref) {
      throw new Error("text 与 ref 至少提供一个");
    }
    const label = text ? `等待文本：${truncate(text, 40)}` : `等待元素：${ref}`;
    return this.trackAction("wait", label, undefined, async () => {
      if (text) {
        await this.page
          .getByText(text, { exact: false })
          .first()
          .waitFor({ state: "visible", timeout });
      }
      if (ref) {
        const { locator } = await this.resolveRef(ref);
        await locator.waitFor({ state: "visible", timeout });
      }
      return {
        url: this.page.url(),
        title: await this.page.title().catch(() => ""),
      };
    });
  }

  async takeScreenshot(fullPage: boolean): Promise<BrowserScreenshot> {
    this.assertNoPendingDialog();
    return this.trackAction(
      "screenshot",
      fullPage ? "整页截图" : "页面截图",
      undefined,
      async () => {
        const buffer = await this.page.screenshot({
          type: "jpeg",
          quality: SCREENSHOT_QUALITY,
          fullPage,
          timeout: 10000,
        });
        const viewport = this.page.viewportSize() ?? DEFAULT_VIEWPORT;
        return {
          dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`,
          width: viewport.width,
          height: viewport.height,
        };
      },
    );
  }

  async back(): Promise<{ url: string }> {
    this.assertNoPendingDialog();
    return this.trackAction("back", "返回上一页", undefined, async () => {
      const response = await this.page
        .goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS })
        .catch(() => null);
      if (!response) {
        throw new Error("没有可返回的上一页历史记录");
      }
      this.clearRefs();
      return { url: this.page.url() };
    });
  }

  async goForward(): Promise<{ url: string }> {
    this.assertNoPendingDialog();
    return this.trackAction("forward", "前进下一页", undefined, async () => {
      const response = await this.page
        .goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS })
        .catch(() => null);
      if (!response) {
        throw new Error("没有可前进的下一页历史记录");
      }
      this.clearRefs();
      return { url: this.page.url() };
    });
  }

  async reload(): Promise<{ url: string }> {
    this.assertNoPendingDialog();
    return this.trackAction("reload", "刷新页面", undefined, async () => {
      await this.page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
      this.clearRefs();
      return { url: this.page.url() };
    });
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

  async getTabs(): Promise<BrowserTabInfo[]> {
    const tabs: BrowserTabInfo[] = [];
    for (let index = 0; index < this.pages.length; index += 1) {
      const page = this.pages[index]!;
      const url = page.url();
      const title = page.isClosed() ? "" : await page.title().catch(() => "");
      tabs.push({ index: index + 1, title, url, active: page === this.page });
    }
    return tabs;
  }

  async newTab(): Promise<BrowserTabInfo[]> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    this.creatingPage = true;
    let page: Page;
    try {
      page = await this.context.newPage();
    } finally {
      this.creatingPage = false;
    }
    if (!this.pages.includes(page)) {
      this.setupPage(page);
      this.pages.push(page);
    }
    await this.activatePage(page, false);
    this.emitAction("tabs", "新建标签页", "done", undefined);
    return this.getTabs();
  }

  async selectTab(index: number): Promise<BrowserTabInfo[]> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    const page = this.resolveTab(index);
    if (page !== this.page) {
      await this.activatePage(page, false);
      const info = await this.getInfo();
      this.emitAction(
        "tabs",
        `切换标签页：${truncate(info.title || info.url || `第 ${index} 个标签页`, 40)}`,
        "done",
        undefined,
      );
    }
    return this.getTabs();
  }

  async closeTab(index?: number): Promise<BrowserTabInfo[]> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    if (this.pages.length <= 1) {
      throw new Error("至少需要保留一个标签页，无法关闭最后一个标签页");
    }
    const activeIndex = this.pages.indexOf(this.page) + 1;
    const targetIndex = index ?? activeIndex;
    const page = this.resolveTab(targetIndex);
    const wasActive = page === this.page;
    this.closingPages.add(page);
    this.pages.splice(targetIndex - 1, 1);
    this.telemetry.removePendingDialog(page);
    try {
      await page.close();
    } catch (error) {
      this.closingPages.delete(page);
      this.log?.(`[browser:${this.id}] 关闭标签页失败：${errorMessage(error)}`);
    }
    this.telemetry.removePage(page);
    if (wasActive) {
      const next = this.pages[Math.min(targetIndex - 1, this.pages.length - 1)]!;
      await this.activatePage(next, false);
    }
    this.emitAction("tabs", `关闭标签页 ${targetIndex}`, "done", undefined);
    return this.getTabs();
  }

  getConsoleMessages(options: ConsoleQueryOptions = {}): ConsoleQueryResult {
    return this.telemetry.getConsoleMessages(this.page, options);
  }

  getNetworkRequests(options: NetworkQueryOptions = {}): NetworkQueryResult {
    return this.telemetry.getNetworkRequests(this.page, options);
  }

  async handleDialog(
    action: "accept" | "dismiss",
    promptText?: string,
  ): Promise<{ info: PendingDialogInfo; url: string }> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    const current = this.telemetry.takePendingDialog(this.page);
    if (!current) {
      throw new Error("当前页面没有待处理的对话框");
    }
    const label = `${action === "accept" ? "接受" : "关闭"}对话框：${truncate(
      current.info.message || current.info.type,
      40,
    )}`;
    const result = await this.trackAction("dialog", label, undefined, async () => {
      if (action === "accept") {
        await current.dialog.accept(promptText);
      } else {
        await current.dialog.dismiss();
      }
      await this.page.waitForTimeout(150).catch(() => undefined);
      return { url: this.page.url() };
    });
    this.telemetry.markDialogHandled(current.info, action);
    return { info: current.info, url: result.url };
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

  private setupPage(page: Page): void {
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    this.telemetry.attachPage(page);
    page.on("close", () => {
      void this.handlePageClosed(page);
    });
  }

  private handleContextPage(page: Page): void {
    if (this.closed || this.pages.includes(page)) {
      return;
    }
    this.setupPage(page);
    this.pages.push(page);
    if (!this.creatingPage) {
      void this.activatePage(page, true).catch((error) => {
        this.log?.(`[browser:${this.id}] 激活新标签页失败：${errorMessage(error)}`);
      });
    }
  }

  private async activatePage(page: Page, announce: boolean): Promise<void> {
    if (this.closed) {
      return;
    }
    const changed = this.page !== page;
    this.page = page;
    if (changed) {
      this.clearRefs();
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

  private async handlePageClosed(page: Page): Promise<void> {
    this.telemetry.removePendingDialog(page);
    if (this.closed) {
      return;
    }
    if (this.closingPages.has(page)) {
      this.closingPages.delete(page);
      this.telemetry.removePage(page);
      return;
    }
    const index = this.pages.indexOf(page);
    if (index >= 0) {
      this.pages.splice(index, 1);
    }
    this.telemetry.removePage(page);
    if (this.pages.length === 0) {
      try {
        this.creatingPage = true;
        const next = await this.context.newPage();
        if (!this.pages.includes(next)) {
          this.setupPage(next);
          this.pages.push(next);
        }
        await this.activatePage(next, false);
      } catch (error) {
        this.log?.(`[browser:${this.id}] 重新创建标签页失败：${errorMessage(error)}`);
      } finally {
        this.creatingPage = false;
      }
      return;
    }
    if (this.page === page) {
      const next = this.pages[Math.min(Math.max(index, 0), this.pages.length - 1)]!;
      await this.activatePage(next, true).catch((error) => {
        this.log?.(`[browser:${this.id}] 切换标签页失败：${errorMessage(error)}`);
      });
    }
  }

  private resolveTab(index: number): Page {
    if (!Number.isInteger(index) || index < 1 || index > this.pages.length) {
      throw new Error(
        `标签页序号无效：${index}（当前共 ${this.pages.length} 个标签页，序号从 1 开始）`,
      );
    }
    return this.pages[index - 1]!;
  }

  private replaceRefs(snapshot: TakenSnapshot): void {
    this.refs.clear();
    for (const item of snapshot.refs) {
      this.refs.set(item.ref, item.label);
    }
  }

  private assertNoPendingDialog(): void {
    const info = this.telemetry.getPendingDialogInfo(this.page);
    if (info) {
      throw new Error(dialogHint(info));
    }
  }

  private clearRefs(): void {
    this.refs.clear();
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

  private async resolveRef(ref: string): Promise<{ locator: Locator; label: string }> {
    const trimmed = String(ref ?? "").trim();
    if (!/^e\d+$/.test(trimmed)) {
      throw new Error(`ref 格式无效：${ref}。请使用 browser_snapshot 返回的 eN 形式。`);
    }
    if (!this.refs.has(trimmed)) {
      throw new Error(`ref ${trimmed} 已失效，请重新调用 browser_snapshot 获取最新 ref。`);
    }
    const locator = this.page.locator(`[data-native-agent-ref="${trimmed}"]`);
    if ((await locator.count()) === 0) {
      this.refs.delete(trimmed);
      throw new Error(`ref ${trimmed} 已失效，请重新调用 browser_snapshot 获取最新 ref。`);
    }
    return { locator: locator.first(), label: this.refs.get(trimmed) ?? "" };
  }

  private async elementCenter(locator: Locator): Promise<ActionPoint | undefined> {
    try {
      const box = await locator.boundingBox({ timeout: 2000 });
      if (!box) {
        return undefined;
      }
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    } catch {
      return undefined;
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
