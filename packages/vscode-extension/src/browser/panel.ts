import * as vscode from "vscode";
import type { BrowserPanelCommand, BrowserPanelEvent } from "@runfold/protocol";
import { RunfoldPanel, type PanelDisposeReason } from "../panels/base.ts";
import { renderWebviewHtml } from "../panels/html.ts";
import { RuntimeTabHost } from "../panels/runtime-tab.ts";

export const BROWSER_VIEW_TYPE = "runfold.browser";

type StateEvent = Extract<BrowserPanelEvent, { type: "state" }>;
type FrameEvent = Extract<BrowserPanelEvent, { type: "frame" }>;
type ActionEvent = Extract<BrowserPanelEvent, { type: "action" }>;

interface BrowserPanelCallbacks {
  isDisposing: () => boolean;
  onReady: (sessionId: string) => void;
  onResize: (sessionId: string, width: number, height: number, dpr?: number) => void;
  onVisibilityChange: (sessionId: string, visible: boolean) => void;
  onCommand: (sessionId: string, command: BrowserPanelCommand) => void;
  onDisposed: (sessionId: string, reason: PanelDisposeReason) => void;
}

interface BrowserPanelViewOptions {
  extensionUri: vscode.Uri;
  sessionId: string;
  callbacks: BrowserPanelCallbacks;
}

export interface BrowserPanelManagerOptions {
  extensionUri: vscode.Uri;
  log: (line: string) => void;
  onUserClose: (sessionId: string) => void;
  /** 面板可见且就绪时请求开启连续画面，隐藏或关闭时暂停 */
  onVisibilityChange?: (sessionId: string, visible: boolean) => void;
  /** 投影容器尺寸与 DPR 变化，用于驱动浏览器视口自适应与高清帧对齐 */
  onResize?: (sessionId: string, width: number, height: number, dpr?: number) => void;
  /** 手动浏览与人工接管指令（导航、前进后退、鼠标/键盘/滚轮输入等） */
  onCommand?: (sessionId: string, command: BrowserPanelCommand) => void;
}

function renderBrowserHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  sessionId: string,
): string {
  const safeSessionId = sessionId.replace(/[^A-Za-z0-9_-]/g, "");
  return renderWebviewHtml({
    webview,
    extensionUri,
    view: "browser",
    title: "浏览器",
    styles: ["browser.css"],
    scripts: [{ file: "browser.js" }],
    data: { "session-id": safeSessionId },
  });
}

/** 浏览器投影面板视图：维护就绪/可见/推流状态，消息与生命周期回调交给管理器 */
class BrowserPanel extends RunfoldPanel<BrowserPanelCommand> {
  visible: boolean;
  private streaming = false;
  private readonly sessionId: string;
  private readonly callbacks: BrowserPanelCallbacks;

  constructor(panel: vscode.WebviewPanel, options: BrowserPanelViewOptions) {
    super({
      panel,
      extensionUri: options.extensionUri,
      html: (webview) => renderBrowserHtml(webview, options.extensionUri, options.sessionId),
    });
    this.sessionId = options.sessionId;
    this.callbacks = options.callbacks;
    this.visible = panel.visible;
  }

  protected override handleMessage(message: BrowserPanelCommand): void {
    if (!message || typeof message !== "object") {
      return;
    }
    switch (message.type) {
      case "ready": {
        this.markWebviewReady();
        this.callbacks.onReady(this.sessionId);
        this.visible = this.panel.visible;
        this.syncStreaming();
        break;
      }
      case "frame_ack": {
        // 低延迟模式下扩展已立即确认 CDP 帧，这里保留协议兼容
        break;
      }
      case "resize": {
        if (
          typeof message.width === "number" &&
          typeof message.height === "number" &&
          Number.isFinite(message.width) &&
          Number.isFinite(message.height) &&
          message.width > 0 &&
          message.height > 0
        ) {
          const dpr =
            typeof message.dpr === "number" && Number.isFinite(message.dpr) && message.dpr > 0
              ? message.dpr
              : undefined;
          this.callbacks.onResize(this.sessionId, message.width, message.height, dpr);
        }
        break;
      }
      default: {
        this.callbacks.onCommand(this.sessionId, message);
        break;
      }
    }
  }

  protected override handleViewStateChange(panel: vscode.WebviewPanel): void {
    const visible = panel.visible;
    if (this.visible !== visible) {
      this.visible = visible;
      this.syncStreaming();
    }
  }

  protected override onPanelDisposed(reason: PanelDisposeReason): void {
    this.visible = false;
    this.resetWebviewReady();
    this.syncStreaming();
    this.callbacks.onDisposed(this.sessionId, reason);
  }

  private syncStreaming(): void {
    const desired = this.isWebviewReady && this.visible && !this.callbacks.isDisposing();
    if (this.streaming === desired) {
      return;
    }
    this.streaming = desired;
    this.callbacks.onVisibilityChange(this.sessionId, desired);
  }
}

/**
 * 浏览器投影面板宿主：只依赖 sessionId、事件流与 Webview 协议，不依赖 Agent 会话。
 * 每个浏览器会话对应一个编辑器标签页；用户关闭标签页时通过回调通知上层关闭对应浏览器会话。
 */
export class BrowserPanelManager {
  private readonly panels = new Map<string, BrowserPanel>();
  private readonly stateCache = new Map<string, StateEvent>();
  private readonly frameCache = new Map<string, FrameEvent>();
  private readonly actionCache = new Map<string, ActionEvent>();
  private readonly tabs: RuntimeTabHost;
  private disposing = false;

  constructor(private readonly options: BrowserPanelManagerOptions) {
    this.tabs = new RuntimeTabHost(options.extensionUri);
  }

  show(sessionId: string, viewColumn?: vscode.ViewColumn): void {
    const existing = this.panels.get(sessionId);
    if (existing) {
      existing.reveal(viewColumn, true);
      return;
    }
    const panel = this.tabs.create({
      viewType: BROWSER_VIEW_TYPE,
      title: "浏览器",
      viewColumn: viewColumn ?? vscode.ViewColumn.Beside,
      preserveFocus: true,
    });
    this.attachPanel(sessionId, panel);
  }

  /** 恢复扩展重载后由 VS Code 重新创建的投影面板；浏览器上下文会在下次工具调用时按需重建 */
  revive(panel: vscode.WebviewPanel, sessionId: string): void {
    const existing = this.panels.get(sessionId);
    if (existing && existing.panel !== panel) {
      this.tabs.dispose(panel);
      return;
    }
    if (!this.stateCache.has(sessionId)) {
      this.stateCache.set(sessionId, {
        type: "state",
        url: "",
        title: "",
        status: "idle",
      });
    }
    this.attachPanel(sessionId, panel);
  }

  handleEvent(sessionId: string, event: BrowserPanelEvent): void {
    if (event.type === "closed") {
      this.clearCache(sessionId);
      this.closePanel(sessionId);
      return;
    }
    if (event.type === "state") {
      this.stateCache.set(sessionId, event);
    } else if (event.type === "frame") {
      this.frameCache.set(sessionId, event);
    } else if (event.type === "action") {
      this.actionCache.set(sessionId, event);
    }
    const record = this.panels.get(sessionId);
    if (!record) {
      return;
    }
    if (event.type === "state") {
      const title = event.title.trim();
      record.setTitle(title ? `浏览器 · ${title.slice(0, 40)}` : "浏览器");
    }
    record.postMessageWhenReady(event);
  }

  closePanel(sessionId: string): void {
    this.clearCache(sessionId);
    const record = this.panels.get(sessionId);
    if (!record) {
      return;
    }
    record.close();
  }

  closeAllPanels(): void {
    for (const sessionId of [...this.panels.keys()]) {
      this.closePanel(sessionId);
    }
  }

  dispose(): void {
    this.disposing = true;
    this.closeAllPanels();
    this.stateCache.clear();
    this.frameCache.clear();
    this.actionCache.clear();
  }

  private attachPanel(sessionId: string, panel: vscode.WebviewPanel): void {
    const view = new BrowserPanel(panel, {
      extensionUri: this.options.extensionUri,
      sessionId,
      callbacks: {
        isDisposing: () => this.disposing,
        onReady: (id) => this.flushCache(id),
        onResize: (id, width, height, dpr) => this.options.onResize?.(id, width, height, dpr),
        onVisibilityChange: (id, visible) => this.options.onVisibilityChange?.(id, visible),
        onCommand: (id, command) => this.options.onCommand?.(id, command),
        onDisposed: (id, reason) => this.handlePanelDisposed(id, panel, reason),
      },
    });
    this.panels.set(sessionId, view);
  }

  private handlePanelDisposed(
    sessionId: string,
    panel: vscode.WebviewPanel,
    reason: PanelDisposeReason,
  ): void {
    const current = this.panels.get(sessionId);
    if (current?.panel !== panel) {
      return;
    }
    this.panels.delete(sessionId);
    this.clearCache(sessionId);
    if (reason === "user" && !this.disposing) {
      this.options.log(`[browser-panel] 用户关闭浏览器标签页 session=${sessionId}`);
      this.options.onUserClose(sessionId);
    }
  }

  private flushCache(sessionId: string): void {
    const record = this.panels.get(sessionId);
    if (!record) {
      return;
    }
    const state = this.stateCache.get(sessionId);
    if (state) {
      record.postMessage(state);
    }
    const frame = this.frameCache.get(sessionId);
    if (frame) {
      record.postMessage(frame);
    }
    const action = this.actionCache.get(sessionId);
    if (action) {
      record.postMessage(action);
    }
  }

  private clearCache(sessionId: string): void {
    this.stateCache.delete(sessionId);
    this.frameCache.delete(sessionId);
    this.actionCache.delete(sessionId);
  }
}
