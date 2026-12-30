import type { Dialog, Page, Request, Response } from "playwright-core";

const MAX_CONSOLE_ENTRIES = 100;
const MAX_NETWORK_ENTRIES = 120;
const MAX_DIALOG_LOG = 50;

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

export interface PendingDialogInfo {
  type: string;
  message: string;
  defaultValue?: string;
}

export interface PendingDialogEntry {
  dialog: Dialog;
  info: PendingDialogInfo;
}

interface PageState {
  console: ConsoleMessageEntry[];
  network: NetworkRequestEntry[];
  requests: Map<Request, NetworkRequestEntry>;
}

export interface PageTelemetryOptions {
  id: string;
  getActivePage(): Page;
  log?(line: string): void;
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

export function dialogHint(info: PendingDialogInfo): string {
  return `当前页面有未处理的对话框（${info.type}）：「${truncate(
    info.message,
    120,
  )}」。请先调用 browser_handle_dialog 处理（action=accept 或 dismiss）。`;
}

/**
 * 页面观测数据采集：按标签页记录 console / network 日志，跟踪待处理对话框，
 * 并在活动页面弹出对话框时通知正在执行的动作。
 */
export class PageTelemetry {
  private readonly pageStates = new Map<Page, PageState>();
  private readonly pendingDialogs = new Map<Page, PendingDialogEntry>();
  private readonly dialogLog: Array<PendingDialogInfo & { handled?: "accept" | "dismiss" }> = [];
  private readonly dialogWaiters = new Set<(info: PendingDialogInfo) => void>();

  constructor(private readonly options: PageTelemetryOptions) {}

  /** 为新页面挂载 console / network / dialog 监听器 */
  attachPage(page: Page): void {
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
  }

  hasPendingDialog(page: Page): boolean {
    return this.pendingDialogs.has(page);
  }

  getPendingDialogInfo(page: Page): PendingDialogInfo | undefined {
    return this.pendingDialogs.get(page)?.info;
  }

  takePendingDialog(page: Page): PendingDialogEntry | undefined {
    const current = this.pendingDialogs.get(page);
    if (current) {
      this.pendingDialogs.delete(page);
    }
    return current;
  }

  /** 在对话框日志中标记对应条目已处理 */
  markDialogHandled(info: PendingDialogInfo, action: "accept" | "dismiss"): void {
    for (let i = this.dialogLog.length - 1; i >= 0; i -= 1) {
      const entry = this.dialogLog[i]!;
      if (!entry.handled && entry.type === info.type && entry.message === info.message) {
        entry.handled = action;
        break;
      }
    }
  }

  getConsoleMessages(page: Page, options: ConsoleQueryOptions = {}): ConsoleQueryResult {
    const entries = this.pageStates.get(page)?.console ?? [];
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

  getNetworkRequests(page: Page, options: NetworkQueryOptions = {}): NetworkQueryResult {
    const entries = this.pageStates.get(page)?.network ?? [];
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

  removePendingDialog(page: Page): void {
    this.pendingDialogs.delete(page);
  }

  removePage(page: Page): void {
    this.pendingDialogs.delete(page);
    this.pageStates.delete(page);
  }

  clearDialogs(): void {
    this.pendingDialogs.clear();
  }

  /** 动作过程中若活动页面弹出对话框，立即结束当前动作并提示模型先处理对话框 */
  async raceWithDialog<T>(work: Promise<T>): Promise<T> {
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

  private handleDialogOpened(page: Page, dialog: Dialog): void {
    const defaultValue = dialog.defaultValue();
    const info: PendingDialogInfo = {
      type: dialog.type(),
      message: dialog.message(),
      ...(defaultValue ? { defaultValue } : {}),
    };
    this.pendingDialogs.set(page, { dialog, info });
    pushBounded(this.dialogLog, { ...info }, MAX_DIALOG_LOG);
    this.options.log?.(
      `[browser:${this.options.id}] 页面弹出对话框：${info.type} ${truncate(info.message, 120)}`,
    );
    if (page === this.options.getActivePage()) {
      for (const notify of [...this.dialogWaiters]) {
        notify(info);
      }
    }
  }
}
