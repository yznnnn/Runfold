import type { Page } from "playwright-core";
import type { BrowserActionKind, BrowserActionStatus } from "@native-agent/protocol";
import type { ActionPoint } from "./session-actions";

export interface BrowserTabInfo {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserTabsHost {
  isClosed(): boolean;
  createPage(): Promise<Page>;
  setupPage(page: Page): void;
  /** 活动页变化后的会话侧处理（清 ref、应用视口、切换画面、广播状态） */
  onActivatePage(page: Page, changed: boolean, announce: boolean): Promise<void>;
  removePendingDialog(page: Page): void;
  removePageState(page: Page): void;
  emitAction(
    kind: BrowserActionKind,
    label: string,
    status: BrowserActionStatus,
    point?: ActionPoint,
  ): void;
  getInfo(): Promise<{ url: string; title: string }>;
  log(message: string): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * 浏览器会话的标签页管理：维护页面列表与活动页，
 * 负责新建/切换/关闭标签页以及 context 新页、页面被关闭时的接管与重建。
 * 页面挂载、视口与画面切换通过宿主回调交给 BrowserSession。
 */
export class BrowserTabs {
  private readonly pages: Page[];
  private readonly closingPages = new Set<Page>();
  private active: Page;
  private creatingPage = false;

  constructor(
    private readonly host: BrowserTabsHost,
    initialPage: Page,
  ) {
    this.pages = [initialPage];
    this.active = initialPage;
  }

  get activePage(): Page {
    return this.active;
  }

  async getTabs(): Promise<BrowserTabInfo[]> {
    const tabs: BrowserTabInfo[] = [];
    for (let index = 0; index < this.pages.length; index += 1) {
      const page = this.pages[index]!;
      const url = page.url();
      const title = page.isClosed() ? "" : await page.title().catch(() => "");
      tabs.push({ index: index + 1, title, url, active: page === this.active });
    }
    return tabs;
  }

  async newTab(): Promise<BrowserTabInfo[]> {
    if (this.host.isClosed()) {
      throw new Error("浏览器会话已关闭");
    }
    this.creatingPage = true;
    let page: Page;
    try {
      page = await this.host.createPage();
    } finally {
      this.creatingPage = false;
    }
    if (!this.pages.includes(page)) {
      this.host.setupPage(page);
      this.pages.push(page);
    }
    await this.activate(page, false);
    this.host.emitAction("tabs", "新建标签页", "done", undefined);
    return this.getTabs();
  }

  async selectTab(index: number): Promise<BrowserTabInfo[]> {
    if (this.host.isClosed()) {
      throw new Error("浏览器会话已关闭");
    }
    const page = this.resolveTab(index);
    if (page !== this.active) {
      await this.activate(page, false);
      const info = await this.host.getInfo();
      this.host.emitAction(
        "tabs",
        `切换标签页：${truncate(info.title || info.url || `第 ${index} 个标签页`, 40)}`,
        "done",
        undefined,
      );
    }
    return this.getTabs();
  }

  async closeTab(index?: number): Promise<BrowserTabInfo[]> {
    if (this.host.isClosed()) {
      throw new Error("浏览器会话已关闭");
    }
    if (this.pages.length <= 1) {
      throw new Error("至少需要保留一个标签页，无法关闭最后一个标签页");
    }
    const activeIndex = this.pages.indexOf(this.active) + 1;
    const targetIndex = index ?? activeIndex;
    const page = this.resolveTab(targetIndex);
    const wasActive = page === this.active;
    this.closingPages.add(page);
    this.pages.splice(targetIndex - 1, 1);
    this.host.removePendingDialog(page);
    try {
      await page.close();
    } catch (error) {
      this.closingPages.delete(page);
      this.host.log(`关闭标签页失败：${errorMessage(error)}`);
    }
    this.host.removePageState(page);
    if (wasActive) {
      const next = this.pages[Math.min(targetIndex - 1, this.pages.length - 1)]!;
      await this.activate(next, false);
    }
    this.host.emitAction("tabs", `关闭标签页 ${targetIndex}`, "done", undefined);
    return this.getTabs();
  }

  /** context 层面出现的新页面（弹窗/外部新建）纳入标签页管理 */
  handleContextPage(page: Page): void {
    if (this.host.isClosed() || this.pages.includes(page)) {
      return;
    }
    this.host.setupPage(page);
    this.pages.push(page);
    if (!this.creatingPage) {
      void this.activate(page, true).catch((error) => {
        this.host.log(`激活新标签页失败：${errorMessage(error)}`);
      });
    }
  }

  async handlePageClosed(page: Page): Promise<void> {
    this.host.removePendingDialog(page);
    if (this.host.isClosed()) {
      return;
    }
    if (this.closingPages.has(page)) {
      this.closingPages.delete(page);
      this.host.removePageState(page);
      return;
    }
    const index = this.pages.indexOf(page);
    if (index >= 0) {
      this.pages.splice(index, 1);
    }
    this.host.removePageState(page);
    if (this.pages.length === 0) {
      try {
        this.creatingPage = true;
        const next = await this.host.createPage();
        if (!this.pages.includes(next)) {
          this.host.setupPage(next);
          this.pages.push(next);
        }
        await this.activate(next, false);
      } catch (error) {
        this.host.log(`重新创建标签页失败：${errorMessage(error)}`);
      } finally {
        this.creatingPage = false;
      }
      return;
    }
    if (this.active === page) {
      const next = this.pages[Math.min(Math.max(index, 0), this.pages.length - 1)]!;
      await this.activate(next, true).catch((error) => {
        this.host.log(`切换标签页失败：${errorMessage(error)}`);
      });
    }
  }

  private async activate(page: Page, announce: boolean): Promise<void> {
    if (this.host.isClosed()) {
      return;
    }
    const changed = this.active !== page;
    this.active = page;
    await this.host.onActivatePage(page, changed, announce);
  }

  private resolveTab(index: number): Page {
    if (!Number.isInteger(index) || index < 1 || index > this.pages.length) {
      throw new Error(
        `标签页序号无效：${index}（当前共 ${this.pages.length} 个标签页，序号从 1 开始）`,
      );
    }
    return this.pages[index - 1]!;
  }
}
