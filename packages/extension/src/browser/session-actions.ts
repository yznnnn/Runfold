import type { Locator, Page } from "playwright-core";
import type { BrowserActionKind } from "@native-agent/protocol";
import { validateBrowserUrl } from "./security";
import type { RefRegistry } from "./session-refs";
import { takePageSnapshot, type TakenSnapshot } from "./snapshot";
import type {
  ConsoleQueryOptions,
  ConsoleQueryResult,
  NetworkQueryOptions,
  NetworkQueryResult,
  PageTelemetry,
  PendingDialogInfo,
} from "./telemetry";

export const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
export const ACTION_TIMEOUT_MS = 5000;
export const NAVIGATION_TIMEOUT_MS = 30000;
const SCREENSHOT_QUALITY = 80;
const MIN_FIND_RESULTS = 1;
const MAX_FIND_RESULTS = 50;
const DEFAULT_FIND_RESULTS = 20;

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

export interface BrowserPageActionHost {
  readonly telemetry: PageTelemetry;
  readonly refs: RefRegistry;
  activePage(): Page;
  isClosed(): boolean;
  assertNoPendingDialog(): void;
  trackAction<T>(
    kind: BrowserActionKind,
    label: string,
    point: ActionPoint | undefined,
    work: () => Promise<T>,
  ): Promise<T>;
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
 * 页面动作与查询：导航、快照/查找、点击/输入/选择/按键/等待/截图、
 * 历史前进后退与刷新、对话框处理、控制台与网络查询。
 * 会话状态、ref 注册表、观测数据与动作追踪由宿主提供。
 */
export class BrowserPageActions {
  constructor(private readonly host: BrowserPageActionHost) {}

  private get page(): Page {
    return this.host.activePage();
  }

  /** 打开新的 http/https 页面并返回页面快照 */
  async navigate(rawUrl: string): Promise<TakenSnapshot> {
    const parsed = validateBrowserUrl(rawUrl);
    this.host.assertNoPendingDialog();
    const label = `打开：${truncate(parsed.href, 100)}`;
    return this.host.trackAction("navigate", label, undefined, async () => {
      this.host.refs.clear();
      await this.page.goto(parsed.href, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      this.host.refs.clear();
      await this.page.waitForTimeout(200);
      return this.snapshot();
    });
  }

  /** 读取当前页面页面结构快照并重建 ref 映射 */
  async snapshot(): Promise<TakenSnapshot> {
    if (this.host.isClosed()) {
      throw new Error("浏览器会话已关闭");
    }
    this.host.assertNoPendingDialog();
    const snapshot = await takePageSnapshot(this.page);
    this.host.refs.replace(snapshot);
    return snapshot;
  }

  /** 按关键词或正则查找当前页面结构，返回匹配节点并重建 ref */
  async find(text: string, options: BrowserFindOptions = {}): Promise<TakenSnapshot> {
    if (this.host.isClosed()) {
      throw new Error("浏览器会话已关闭");
    }
    this.host.assertNoPendingDialog();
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
    this.host.refs.replace(snapshot);
    return snapshot;
  }

  async click(ref: string): Promise<{ url: string }> {
    this.host.assertNoPendingDialog();
    const { locator, label } = await this.resolveRef(ref);
    const point = await this.elementCenter(locator);
    const urlBefore = this.page.url();
    return this.host.trackAction("click", `点击：${label || ref}`, point, async () => {
      await locator.click({ timeout: ACTION_TIMEOUT_MS });
      if (this.page.url() !== urlBefore) {
        this.host.refs.clear();
      }
      return { url: this.page.url() };
    });
  }

  async type(ref: string, text: string, submit: boolean): Promise<{ url: string }> {
    this.host.assertNoPendingDialog();
    const { locator, label } = await this.resolveRef(ref);
    const point = await this.elementCenter(locator);
    const urlBefore = this.page.url();
    return this.host.trackAction("type", `输入：${label || ref}`, point, async () => {
      await locator.fill(text, { timeout: ACTION_TIMEOUT_MS });
      if (submit) {
        await this.page.keyboard.press("Enter");
        await this.page.waitForTimeout(150);
        if (this.page.url() !== urlBefore) {
          this.host.refs.clear();
        }
      }
      return { url: this.page.url() };
    });
  }

  async selectOption(ref: string, values: string[]): Promise<{ url: string }> {
    this.host.assertNoPendingDialog();
    const { locator, label } = await this.resolveRef(ref);
    const point = await this.elementCenter(locator);
    return this.host.trackAction("select", `选择：${label || ref}`, point, async () => {
      await locator.selectOption(values, { timeout: ACTION_TIMEOUT_MS });
      return { url: this.page.url() };
    });
  }

  async pressKey(key: string): Promise<{ url: string }> {
    this.host.assertNoPendingDialog();
    const urlBefore = this.page.url();
    return this.host.trackAction("press", `按键：${truncate(key, 40)}`, undefined, async () => {
      await this.page.keyboard.press(key);
      await this.page.waitForTimeout(150);
      if (this.page.url() !== urlBefore) {
        this.host.refs.clear();
      }
      return { url: this.page.url() };
    });
  }

  async waitFor(options: BrowserWaitOptions): Promise<{ url: string; title: string }> {
    this.host.assertNoPendingDialog();
    const timeout = clampInt(options.timeoutMs, 500, 30000, 5000);
    const text = options.text?.trim();
    const ref = options.ref?.trim();
    if (!text && !ref) {
      throw new Error("text 与 ref 至少提供一个");
    }
    const label = text ? `等待文本：${truncate(text, 40)}` : `等待元素：${ref}`;
    return this.host.trackAction("wait", label, undefined, async () => {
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
    this.host.assertNoPendingDialog();
    return this.host.trackAction(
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
    this.host.assertNoPendingDialog();
    return this.host.trackAction("back", "返回上一页", undefined, async () => {
      const response = await this.page
        .goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS })
        .catch(() => null);
      if (!response) {
        throw new Error("没有可返回的上一页历史记录");
      }
      this.host.refs.clear();
      return { url: this.page.url() };
    });
  }

  async goForward(): Promise<{ url: string }> {
    this.host.assertNoPendingDialog();
    return this.host.trackAction("forward", "前进下一页", undefined, async () => {
      const response = await this.page
        .goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS })
        .catch(() => null);
      if (!response) {
        throw new Error("没有可前进的下一页历史记录");
      }
      this.host.refs.clear();
      return { url: this.page.url() };
    });
  }

  async reload(): Promise<{ url: string }> {
    this.host.assertNoPendingDialog();
    return this.host.trackAction("reload", "刷新页面", undefined, async () => {
      await this.page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
      this.host.refs.clear();
      return { url: this.page.url() };
    });
  }

  getConsoleMessages(options: ConsoleQueryOptions = {}): ConsoleQueryResult {
    return this.host.telemetry.getConsoleMessages(this.page, options);
  }

  getNetworkRequests(options: NetworkQueryOptions = {}): NetworkQueryResult {
    return this.host.telemetry.getNetworkRequests(this.page, options);
  }

  async handleDialog(
    action: "accept" | "dismiss",
    promptText?: string,
  ): Promise<{ info: PendingDialogInfo; url: string }> {
    if (this.host.isClosed()) {
      throw new Error("浏览器会话已关闭");
    }
    const current = this.host.telemetry.takePendingDialog(this.page);
    if (!current) {
      throw new Error("当前页面没有待处理的对话框");
    }
    const label = `${action === "accept" ? "接受" : "关闭"}对话框：${truncate(
      current.info.message || current.info.type,
      40,
    )}`;
    const result = await this.host.trackAction("dialog", label, undefined, async () => {
      if (action === "accept") {
        await current.dialog.accept(promptText);
      } else {
        await current.dialog.dismiss();
      }
      await this.page.waitForTimeout(150).catch(() => undefined);
      return { url: this.page.url() };
    });
    this.host.telemetry.markDialogHandled(current.info, action);
    return { info: current.info, url: result.url };
  }

  private async resolveRef(ref: string): Promise<{ locator: Locator; label: string }> {
    return this.host.refs.resolve(this.page, ref);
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
}
