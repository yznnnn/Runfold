import * as vscode from "vscode";
import type { ComputerPanelCommand, ComputerPanelEvent } from "@runfold/protocol";
import { RunfoldPanel, type PanelDisposeReason } from "../panels/base.ts";
import { renderWebviewHtml } from "../panels/html.ts";
import { RuntimeTabHost } from "../panels/runtime-tab.ts";

export const COMPUTER_VIEW_TYPE = "runfold.computer";

type StateEvent = Extract<ComputerPanelEvent, { type: "state" }>;
type FrameEvent = Extract<ComputerPanelEvent, { type: "frame" }>;

interface ComputerPanelViewOptions {
  extensionUri: vscode.Uri;
  callbacks: {
    isDisposing(): boolean;
    onReady(): void;
    onResize(width: number, height: number, dpr: number): void;
    onVisibilityChange(visible: boolean): void;
    onCommand(command: ComputerPanelCommand): void;
    onDisposed(reason: PanelDisposeReason): void;
  };
}

function renderComputerHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  return renderWebviewHtml({
    webview,
    extensionUri,
    view: "computer",
    title: "电脑桌面",
    styles: ["computer.css"],
    scripts: [{ file: "computer.js" }],
  });
}

class ComputerPanel extends RunfoldPanel<ComputerPanelCommand> {
  visible: boolean;
  private streaming = false;
  private readonly callbacks: ComputerPanelViewOptions["callbacks"];

  constructor(panel: vscode.WebviewPanel, options: ComputerPanelViewOptions) {
    super({
      panel,
      extensionUri: options.extensionUri,
      html: (webview) => renderComputerHtml(webview, options.extensionUri),
    });
    this.callbacks = options.callbacks;
    this.visible = panel.visible;
  }

  protected override handleMessage(message: ComputerPanelCommand): void {
    if (!message || typeof message !== "object") {
      return;
    }
    switch (message.type) {
      case "ready": {
        this.markWebviewReady();
        this.visible = this.panel.visible;
        this.callbacks.onReady();
        this.syncStreaming();
        break;
      }
      case "resize": {
        const { width, height } = message;
        if (
          Number.isFinite(width) &&
          Number.isFinite(height) &&
          width > 0 &&
          height > 0
        ) {
          const dpr =
            typeof message.dpr === "number" && Number.isFinite(message.dpr) && message.dpr > 0
              ? message.dpr
              : 1;
          this.callbacks.onResize(width, height, dpr);
        }
        break;
      }
      default:
        this.callbacks.onCommand(message);
        break;
    }
  }

  protected override handleViewStateChange(panel: vscode.WebviewPanel): void {
    this.visible = panel.visible;
    this.syncStreaming();
  }

  protected override onPanelDisposed(_reason: PanelDisposeReason): void {
    this.visible = false;
    this.resetWebviewReady();
    this.syncStreaming();
  }

  syncVisibility(): void {
    this.visible = this.panel.visible;
    this.syncStreaming();
  }

  private syncStreaming(): void {
    const desired = this.isWebviewReady && this.visible && !this.callbacks.isDisposing();
    if (this.streaming === desired) {
      return;
    }
    this.streaming = desired;
    this.callbacks.onVisibilityChange(desired);
  }
}

export interface ComputerPanelManagerOptions {
  extensionUri: vscode.Uri;
  log: (line: string) => void;
  onResize?(width: number, height: number, dpr: number): void;
  onVisibilityChange(visible: boolean): void;
  onCommand(command: ComputerPanelCommand): void;
  onPanelClosed(): void;
}

/** 「电脑桌面」投影标签页单例管理器：默认不创建，仅在用户打开时存在；切后台暂停、关闭彻底停流 */
export class ComputerPanelManager {
  private view?: ComputerPanel;
  private stateCache?: StateEvent;
  private frameCache?: FrameEvent;
  private readonly tabs: RuntimeTabHost;
  private disposing = false;

  constructor(private readonly options: ComputerPanelManagerOptions) {
    this.tabs = new RuntimeTabHost(options.extensionUri);
  }

  get isOpen(): boolean {
    return Boolean(this.view && !this.view.isDisposed);
  }

  show(viewColumn?: vscode.ViewColumn): void {
    if (this.view && !this.view.isDisposed) {
      this.view.reveal(viewColumn ?? this.view.panel.viewColumn, true);
      this.view.syncVisibility();
      return;
    }
    const panel = this.tabs.create({
      viewType: COMPUTER_VIEW_TYPE,
      title: "电脑桌面",
      viewColumn: viewColumn ?? vscode.ViewColumn.Beside,
      preserveFocus: true,
    });
    this.attachPanel(panel);
  }

  /** 扩展重载后恢复面板外壳，推流在面板 ready 且 visible 时按需懒恢复 */
  revive(panel: vscode.WebviewPanel): void {
    if (this.view && !this.view.isDisposed && this.view.panel !== panel) {
      this.tabs.dispose(panel);
      return;
    }
    if (!this.stateCache) {
      this.stateCache = { type: "state", status: "idle", takeover: false };
    }
    this.attachPanel(panel);
  }

  postEvent(event: ComputerPanelEvent): void {
    if (event.type === "closed") {
      this.close();
      return;
    }
    if (event.type === "state") {
      this.stateCache = event;
      this.view?.setTitle(event.takeover ? "电脑桌面 · 接管中" : "电脑桌面");
    } else if (event.type === "frame") {
      this.frameCache = event;
    }
    this.view?.postMessageWhenReady(event);
  }

  close(): void {
    const current = this.view;
    this.view = undefined;
    this.stateCache = undefined;
    this.frameCache = undefined;
    current?.close();
  }

  dispose(): void {
    this.disposing = true;
    this.close();
  }

  private attachPanel(panel: vscode.WebviewPanel): void {
    let disposedHandled = false;
    const view = new ComputerPanel(panel, {
      extensionUri: this.options.extensionUri,
      callbacks: {
        isDisposing: () => this.disposing,
        onReady: () => this.flushCache(),
        onResize: (width, height, dpr) => this.options.onResize?.(width, height, dpr),
        onVisibilityChange: (visible) => this.options.onVisibilityChange(visible),
        onCommand: (command) => this.options.onCommand(command),
        onDisposed: (reason) => {
          if (disposedHandled) {
            return;
          }
          disposedHandled = true;
          if (this.view?.panel !== panel) {
            return;
          }
          this.view = undefined;
          this.stateCache = undefined;
          this.frameCache = undefined;
          if (!this.disposing) {
            this.options.log(`[computer-panel] 投影标签页已关闭（reason=${reason}）`);
            this.options.onPanelClosed();
          }
        },
      },
    });
    this.view = view;
  }

  private flushCache(): void {
    if (!this.view) {
      return;
    }
    if (this.stateCache) {
      this.view.postMessage(this.stateCache);
    }
    if (this.frameCache) {
      this.view.postMessage(this.frameCache);
    }
  }
}
