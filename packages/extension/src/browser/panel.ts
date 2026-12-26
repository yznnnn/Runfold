import * as crypto from "node:crypto";
import * as vscode from "vscode";
import type { BrowserPanelCommand, BrowserPanelEvent } from "@native-agent/protocol";

export const BROWSER_VIEW_TYPE = "nativeAgent.browser";

type StateEvent = Extract<BrowserPanelEvent, { type: "state" }>;
type FrameEvent = Extract<BrowserPanelEvent, { type: "frame" }>;
type ActionEvent = Extract<BrowserPanelEvent, { type: "action" }>;

interface PanelRecord {
  panel: vscode.WebviewPanel;
  disposables: vscode.Disposable[];
  ready: boolean;
  visible: boolean;
  streaming: boolean;
  suppressClose: boolean;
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

/**
 * 浏览器投影面板宿主：只依赖 sessionId、事件流与 Webview 协议，不依赖 Agent 会话。
 * 每个浏览器会话对应一个编辑器标签页；用户关闭标签页时通过回调通知上层关闭对应浏览器会话。
 */
export class BrowserPanelManager {
  private readonly panels = new Map<string, PanelRecord>();
  private readonly stateCache = new Map<string, StateEvent>();
  private readonly frameCache = new Map<string, FrameEvent>();
  private readonly actionCache = new Map<string, ActionEvent>();
  private disposing = false;

  constructor(private readonly options: BrowserPanelManagerOptions) {}

  show(sessionId: string, viewColumn?: vscode.ViewColumn): void {
    const existing = this.panels.get(sessionId);
    if (existing) {
      existing.panel.reveal(viewColumn ?? existing.panel.viewColumn, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      BROWSER_VIEW_TYPE,
      "浏览器",
      { viewColumn: viewColumn ?? vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
      },
    );
    this.attachPanel(sessionId, panel);
  }

  /** 恢复扩展重载后由 VS Code 重新创建的投影面板；浏览器上下文会在下次工具调用时按需重建 */
  revive(panel: vscode.WebviewPanel, sessionId: string): void {
    const existing = this.panels.get(sessionId);
    if (existing && existing.panel !== panel) {
      panel.dispose();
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
      record.panel.title = title ? `浏览器 · ${title.slice(0, 40)}` : "浏览器";
    }
    if (record.ready) {
      void record.panel.webview.postMessage(event);
    }
  }

  closePanel(sessionId: string): void {
    this.clearCache(sessionId);
    const record = this.panels.get(sessionId);
    if (!record) {
      return;
    }
    record.suppressClose = true;
    record.visible = false;
    record.ready = false;
    this.syncStreaming(sessionId, record);
    this.panels.delete(sessionId);
    for (const disposable of record.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // 忽略释放异常
      }
    }
    try {
      record.panel.dispose();
    } catch {
      // 面板可能已被 VS Code 关闭
    }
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
    const record: PanelRecord = {
      panel,
      disposables: [],
      ready: false,
      visible: panel.visible,
      streaming: false,
      suppressClose: false,
    };
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.options.extensionUri, "assets", "runfold-light.svg"),
      dark: vscode.Uri.joinPath(this.options.extensionUri, "assets", "runfold-dark.svg"),
    };
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
    };
    panel.webview.html = this.buildHtml(panel.webview, sessionId);
    record.disposables.push(
      panel.webview.onDidReceiveMessage((message: BrowserPanelCommand) => {
        this.handleCommand(sessionId, record, message);
      }),
    );
    record.disposables.push(
      panel.onDidChangeViewState((event) => {
        if (this.panels.get(sessionId) !== record) {
          return;
        }
        const visible = event.webviewPanel.visible;
        if (record.visible !== visible) {
          record.visible = visible;
          this.syncStreaming(sessionId, record);
        }
      }),
    );
    record.disposables.push(
      panel.onDidDispose(() => {
        if (this.panels.get(sessionId) !== record) {
          return;
        }
        record.visible = false;
        record.ready = false;
        this.syncStreaming(sessionId, record);
        this.panels.delete(sessionId);
        this.clearCache(sessionId);
        for (const disposable of record.disposables.splice(0)) {
          try {
            disposable.dispose();
          } catch {
            // 忽略释放异常
          }
        }
        if (!record.suppressClose && !this.disposing) {
          this.options.log(`[browser-panel] 用户关闭浏览器标签页 session=${sessionId}`);
          this.options.onUserClose(sessionId);
        }
      }),
    );
    this.panels.set(sessionId, record);
  }

  private handleCommand(sessionId: string, record: PanelRecord, message: BrowserPanelCommand): void {
    if (!message || typeof message !== "object") {
      return;
    }
    switch (message.type) {
      case "ready": {
        record.ready = true;
        this.flushCache(sessionId, record);
        record.visible = record.panel.visible;
        this.syncStreaming(sessionId, record);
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
          this.options.onResize?.(sessionId, message.width, message.height, dpr);
        }
        break;
      }
      default: {
        this.options.onCommand?.(sessionId, message);
        break;
      }
    }
  }

  private syncStreaming(sessionId: string, record: PanelRecord): void {
    const desired = record.ready && record.visible && !this.disposing;
    if (record.streaming === desired) {
      return;
    }
    record.streaming = desired;
    this.options.onVisibilityChange?.(sessionId, desired);
  }

  private flushCache(sessionId: string, record: PanelRecord): void {
    const state = this.stateCache.get(sessionId);
    if (state) {
      void record.panel.webview.postMessage(state);
    }
    const frame = this.frameCache.get(sessionId);
    if (frame) {
      void record.panel.webview.postMessage(frame);
    }
    const action = this.actionCache.get(sessionId);
    if (action) {
      void record.panel.webview.postMessage(action);
    }
  }

  private clearCache(sessionId: string): void {
    this.stateCache.delete(sessionId);
    this.frameCache.delete(sessionId);
    this.actionCache.delete(sessionId);
  }

  private buildHtml(webview: vscode.Webview, sessionId: string): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.options.extensionUri, "dist", "browser.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.options.extensionUri, "dist", "browser.css"),
    );
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    const safeSessionId = sessionId.replace(/[^A-Za-z0-9_-]/g, "");
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>浏览器</title>
</head>
<body>
  <div id="root" data-view="browser" data-session-id="${safeSessionId}"></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}
