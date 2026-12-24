import type { BrowserContext, Dialog, Locator, Page, Request, Response } from "playwright-core";
import type {
  BrowserActionKind,
  BrowserActionStatus,
  BrowserPanelEvent,
  BrowserStatus,
} from "./protocol";
import { PageScreencast } from "./screencast";
import { validateBrowserUrl } from "./security";
import { takePageSnapshot, type TakenSnapshot } from "./snapshot";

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
const MAX_CONSOLE_ENTRIES = 100;
const MAX_NETWORK_ENTRIES = 120;
const MAX_DIALOG_LOG = 50;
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

export interface ConsoleMessageEntry {
  type: string;
  text: string;
  ts: number;
}

export interface ConsoleQueryOptions {
  level?: "all" | "error" | "warning";
  limit?: number;
}

export interface ConsoleQueryResult {
  total: number;
  entries: ConsoleMessageEntry[];
}

export interface NetworkRequestEntry {
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  ok?: boolean;
  failure?: string;
  ts: number;
}

export interface NetworkQueryOptions {
  filter?: string;
  onlyFailed?: boolean;
  limit?: number;
}

export interface NetworkQueryResult {
  total: number;
  entries: NetworkRequestEntry[];
}

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface PendingDialogInfo {
  type: string;
  message: string;
  defaultValue?: string;
}

interface PageState {
  console: ConsoleMessageEntry[];
  network: NetworkRequestEntry[];
  requests: Map<Request, NetworkRequestEntry>;
}

interface PendingDialogEntry {
  dialog: Dialog;
  info: PendingDialogInfo;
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

function pushBounded<T>(list: T[], item: T, max: number): void {
  list.push(item);
  while (list.length > max) {
    list.shift();
  }
}

function dialogHint(info: PendingDialogInfo): string {
  return `当前页面有未处理的对话框（${info.type}）：「${truncate(
    info.message,
    120,
  )}」。请先调用 browser_handle_dialog 处理（action=accept 或 dismiss）。`;
}

/**
 * 一个浏览器页面（标签页）的会话单元：
 * 负责多标签页、导航、快照/ref 注册、交互操作、连续画面、日志采集与生命周期。
 * 不依赖 Agent 会话。
 */
export class BrowserSession {
  readonly id: string;
  private readonly context: BrowserContext;
  private readonly emitEvent: (event: BrowserPanelEvent) => void;
  private readonly log?: (line: string) => void;
  private readonly pages: Page[] = [];
  private readonly pageStates = new Map<Page, PageState>();
  private readonly pendingDialogs = new Map<Page, PendingDialogEntry>();
  private readonly dialogLog: Array<PendingDialogInfo & { handled?: "accept" | "dismiss" }> = [];
  private readonly dialogWaiters = new Set<(info: PendingDialogInfo) => void>();
  private readonly refs = new Map<string, string>();
  private readonly closingPages = new Set<Page>();
  private readonly screencast: PageScreencast;
  private page: Page;
  private viewport: { width: number; height: number };
  private inputQueue: Promise<void> = Promise.resolve();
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
    return this.pendingDialogs.has(this.page);
  }

  getPendingDialogInfo(): PendingDialogInfo | undefined {
    return this.pendingDialogs.get(this.page)?.info;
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
    if (this.closed || !Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }
    const px = x;
    const py = y;
    const count = Math.min(3, Math.max(1, Math.floor(clickCount)));
    this.enqueueInput(async () => {
      await this.page.mouse.move(px, py);
      if (action === "down") {
        await this.page.mouse.down({ button, clickCount: count });
      } else if (action === "up") {
        await this.page.mouse.up({ button, clickCount: count });
      }
    });
  }

  inputWheel(deltaX: number, deltaY: number, x: number, y: number): void {
    if (
      this.closed ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY)
    ) {
      return;
    }
    const px = x;
    const py = y;
    const dx = Math.max(-2000, Math.min(2000, deltaX));
    const dy = Math.max(-2000, Math.min(2000, deltaY));
    this.enqueueInput(async () => {
      await this.page.mouse.move(px, py);
      await this.page.mouse.wheel(dx, dy);
    });
  }

  inputKey(key: string, modifiers: string[] = []): void {
    if (this.closed || !key || key.length > 40) {
      return;
    }
    const allowed = new Set(["Alt", "Control", "Meta", "Shift"]);
    const combo = [...modifiers.filter((item) => allowed.has(item)).slice(0, 3), key].join("+");
    this.enqueueInput(async () => {
      await this.page.keyboard.press(combo);
    });
  }

  inputText(text: string): void {
    if (this.closed || !text) {
      return;
    }
    this.enqueueInput(async () => {
      await this.page.keyboard.insertText(text);
    });
  }

  private enqueueInput(task: () => Promise<void>): void {
    this.inputQueue = this.inputQueue.then(async () => {
      if (this.closed) {
        return;
      }
      try {
        await task();
      } catch (error) {
        this.log?.(`[browser:${this.id}] 人工输入注入失败：${errorMessage(error)}`);
      }
    });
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
    this.pendingDialogs.delete(page);
    try {
      await page.close();
    } catch (error) {
      this.closingPages.delete(page);
      this.log?.(`[browser:${this.id}] 关闭标签页失败：${errorMessage(error)}`);
    }
    this.pageStates.delete(page);
    if (wasActive) {
      const next = this.pages[Math.min(targetIndex - 1, this.pages.length - 1)]!;
      await this.activatePage(next, false);
    }
    this.emitAction("tabs", `关闭标签页 ${targetIndex}`, "done", undefined);
    return this.getTabs();
  }

  getConsoleMessages(options: ConsoleQueryOptions = {}): ConsoleQueryResult {
    const entries = this.pageStates.get(this.page)?.console ?? [];
    const level = options.level ?? "all";
    let filtered = entries;
    if (level === "error") {
      filtered = entries.filter(
        (entry) => entry.type === "error" || entry.type === "pageerror" || entry.type === "assert",
      );
    } else if (level === "warning") {
      filtered = entries.filter(
        (entry) =>
          entry.type === "warning" ||
          entry.type === "warn" ||
          entry.type === "error" ||
          entry.type === "pageerror" ||
          entry.type === "assert",
      );
    }
    const limit = clampInt(options.limit, 1, MAX_CONSOLE_ENTRIES, 30);
    return { total: filtered.length, entries: filtered.slice(-limit) };
  }

  getNetworkRequests(options: NetworkQueryOptions = {}): NetworkQueryResult {
    const entries = this.pageStates.get(this.page)?.network ?? [];
    const needle = options.filter?.trim().toLowerCase() ?? "";
    let filtered = entries;
    if (needle) {
      filtered = filtered.filter((entry) => entry.url.toLowerCase().includes(needle));
    }
    if (options.onlyFailed) {
      filtered = filtered.filter(
        (entry) => entry.failure !== undefined || (entry.status !== undefined && entry.status >= 400),
      );
    }
    const limit = clampInt(options.limit, 1, MAX_NETWORK_ENTRIES, 30);
    return { total: filtered.length, entries: filtered.slice(-limit) };
  }

  async handleDialog(
    action: "accept" | "dismiss",
    promptText?: string,
  ): Promise<{ info: PendingDialogInfo; url: string }> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    const current = this.pendingDialogs.get(this.page);
    if (!current) {
      throw new Error("当前页面没有待处理的对话框");
    }
    this.pendingDialogs.delete(this.page);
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
    for (let i = this.dialogLog.length - 1; i >= 0; i -= 1) {
      const entry = this.dialogLog[i]!;
      if (!entry.handled && entry.type === current.info.type && entry.message === current.info.message) {
        entry.handled = action;
        break;
      }
    }
    return { info: current.info, url: result.url };
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.refs.clear();
    this.pendingDialogs.clear();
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
    const state: PageState = { console: [], network: [], requests: new Map() };
    this.pageStates.set(page, state);
    page.on("console", (message) => {
      pushBounded(
        state.console,
        { type: message.type(), text: message.text(), ts: Date.now() },
        MAX_CONSOLE_ENTRIES,
      );
    });
    page.on("pageerror", (error) => {
      pushBounded(
        state.console,
        { type: "pageerror", text: error.message || String(error), ts: Date.now() },
        MAX_CONSOLE_ENTRIES,
      );
    });
    page.on("request", (request) => {
      const entry: NetworkRequestEntry = {
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        ts: Date.now(),
      };
      pushBounded(state.network, entry, MAX_NETWORK_ENTRIES);
      state.requests.set(request, entry);
    });
    page.on("response", (response: Response) => {
      const request = response.request();
      let entry = state.requests.get(request);
      if (!entry) {
        entry = {
          method: request.method(),
          url: request.url(),
          resourceType: request.resourceType(),
          ts: Date.now(),
        };
        pushBounded(state.network, entry, MAX_NETWORK_ENTRIES);
        state.requests.set(request, entry);
      }
      entry.status = response.status();
      entry.statusText = response.statusText();
      entry.ok = response.ok();
    });
    page.on("requestfailed", (request) => {
      const entry = state.requests.get(request);
      if (entry) {
        entry.failure = request.failure()?.errorText ?? "request failed";
        entry.ok = false;
      }
    });
    page.on("dialog", (dialog) => {
      this.handleDialogOpened(page, dialog);
    });
    page.on("close", () => {
      void this.handlePageClosed(page);
    });
  }

  private handleDialogOpened(page: Page, dialog: Dialog): void {
    const defaultValue = dialog.defaultValue();
    const info: PendingDialogInfo = {
      type: dialog.type(),
      message: dialog.message(),
      ...(defaultValue ? { defaultValue } : {}),
    };
    this.pendingDialogs.set(page, { dialog, info });
    pushBounded(this.dialogLog, { ...info }, MAX_DIALOG_LOG);
    this.log?.(
      `[browser:${this.id}] 页面弹出对话框：${info.type} ${truncate(info.message, 120)}`,
    );
    if (page === this.page) {
      for (const notify of [...this.dialogWaiters]) {
        notify(info);
      }
    }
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
    this.pendingDialogs.delete(page);
    if (this.closed) {
      return;
    }
    if (this.closingPages.has(page)) {
      this.closingPages.delete(page);
      this.pageStates.delete(page);
      return;
    }
    const index = this.pages.indexOf(page);
    if (index >= 0) {
      this.pages.splice(index, 1);
    }
    this.pageStates.delete(page);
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
    const info = this.pendingDialogs.get(this.page)?.info;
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
      const result = await this.raceWithDialog(work());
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

  /** 动作过程中若页面弹出对话框，立即结束当前动作并提示模型先处理对话框 */
  private async raceWithDialog<T>(work: Promise<T>): Promise<T> {
    let notify: ((info: PendingDialogInfo) => void) | undefined;
    const dialogPromise = new Promise<never>((_, reject) => {
      notify = (info: PendingDialogInfo) => {
        reject(new Error(dialogHint(info)));
      };
    });
    if (notify) {
      this.dialogWaiters.add(notify);
    }
    try {
      return await Promise.race([work, dialogPromise]);
    } finally {
      if (notify) {
        this.dialogWaiters.delete(notify);
      }
      // 对话框抢先结束动作时，原动作 Promise 之后可能完成或失败，忽略其后续结果
      work.catch(() => undefined);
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
