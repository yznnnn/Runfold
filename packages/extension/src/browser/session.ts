import type { BrowserContext, Locator, Page } from "playwright-core";
import type {
  BrowserActionKind,
  BrowserActionStatus,
  BrowserPanelEvent,
  BrowserStatus,
} from "./protocol";
import { validateBrowserUrl } from "./security";
import { takePageSnapshot, type TakenSnapshot } from "./snapshot";

const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const ACTION_TIMEOUT_MS = 5000;
const NAVIGATION_TIMEOUT_MS = 30000;
const SETTLE_MS = 150;
const FRAME_QUALITY = 55;
const SCREENSHOT_QUALITY = 80;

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * 一个浏览器页面（标签页）的会话单元：
 * 负责导航、快照/ref 注册、交互操作、帧推送与生命周期，不依赖 Agent 会话。
 */
export class BrowserSession {
  readonly id: string;
  private readonly context: BrowserContext;
  private readonly page: Page;
  private readonly emitEvent: (event: BrowserPanelEvent) => void;
  private readonly log?: (line: string) => void;
  private readonly refs = new Map<string, string>();
  private frameSeq = 0;
  private closed = false;

  constructor(init: BrowserSessionInit) {
    this.id = init.id;
    this.context = init.context;
    this.page = init.page;
    this.emitEvent = init.emit;
    if (init.log) {
      this.log = init.log;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async initialize(): Promise<void> {
    await this.publishPageState("running");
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

  /** 读取当前页面无障碍快照并重建 ref 映射 */
  async snapshot(): Promise<TakenSnapshot> {
    if (this.closed) {
      throw new Error("浏览器会话已关闭");
    }
    const snapshot = await takePageSnapshot(this.page);
    this.refs.clear();
    for (const item of snapshot.refs) {
      this.refs.set(item.ref, item.label);
    }
    return snapshot;
  }

  async click(ref: string): Promise<{ url: string }> {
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
    const { locator, label } = await this.resolveRef(ref);
    const point = await this.elementCenter(locator);
    return this.trackAction("select", `选择：${label || ref}`, point, async () => {
      await locator.selectOption(values, { timeout: ACTION_TIMEOUT_MS });
      return { url: this.page.url() };
    });
  }

  async pressKey(key: string): Promise<{ url: string }> {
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
    const timeout = Math.min(Math.max(options.timeoutMs ?? 5000, 500), 30000);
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
    return this.trackAction("screenshot", fullPage ? "整页截图" : "页面截图", undefined, async () => {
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
    });
  }

  async back(): Promise<{ url: string }> {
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

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.refs.clear();
    try {
      await this.context.close();
    } catch (error) {
      this.log?.(`[browser:${this.id}] 关闭上下文失败：${errorMessage(error)}`);
    }
  }

  private clearRefs(): void {
    this.refs.clear();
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
      const result = await work();
      await this.settle();
      await this.publishPageState("running");
      await this.emitFrame();
      this.emitAction(kind, label, "done", point);
      return result;
    } catch (error) {
      this.emitAction(kind, label, "error", point);
      await this.publishPageState("error", errorMessage(error)).catch(() => undefined);
      throw error;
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
        image: `data:image/jpeg;base64,${buffer.toString("base64")}`,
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
