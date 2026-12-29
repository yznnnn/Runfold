import * as vscode from "vscode";

export interface RunfoldPanelOptions {
  panel: vscode.WebviewPanel;
  extensionUri: vscode.Uri;
  /** 在 Webview 选项配置完成后生成页面 HTML */
  html: (webview: vscode.Webview) => string;
}

/** user=用户或 VS Code 关闭标签页；host=Runfold 宿主主动关闭 */
export type PanelDisposeReason = "user" | "host";

/**
 * Runfold 面板基类：只负责已挂载 WebviewPanel 的公共壳层，
 * 包括图标、Webview 选项、HTML 挂载、消息/可见性/关闭监听、ready 状态与消息发送保护。
 * 标签页的创建与序列化恢复由文档型或运行时宿主负责，子类只实现各自业务协议。
 */
export abstract class RunfoldPanel<Message = unknown> {
  readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private webviewReady = false;
  private disposed = false;

  protected constructor(options: RunfoldPanelOptions) {
    this.panel = options.panel;
    this.panel.iconPath = {
      light: vscode.Uri.joinPath(options.extensionUri, "assets", "runfold-light.svg"),
      dark: vscode.Uri.joinPath(options.extensionUri, "assets", "runfold-dark.svg"),
    };
    this.panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(options.extensionUri, "dist")],
    };
    this.panel.webview.html = options.html(this.panel.webview);
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((message: Message) => {
        if (!this.disposed) {
          this.handleMessage(message);
        }
      }),
      this.panel.onDidChangeViewState((event) => {
        if (!this.disposed) {
          this.handleViewStateChange(event.webviewPanel);
        }
      }),
      this.panel.onDidDispose(() => {
        if (this.disposed) {
          return;
        }
        this.finishDispose();
        this.onPanelDisposed("user");
      }),
    );
  }

  get isWebviewReady(): boolean {
    return this.webviewReady;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** 处理 Webview 消息（子类实现各自协议） */
  protected abstract handleMessage(message: Message): void;

  /** 标签页可见性或激活状态变化 */
  protected handleViewStateChange(_panel: vscode.WebviewPanel): void {}

  /**
   * 标签页关闭后的业务清理：
   * user=用户或 VS Code 关闭；host=Runfold 宿主主动关闭
   */
  protected onPanelDisposed(_reason: PanelDisposeReason): void {}

  protected markWebviewReady(): void {
    this.webviewReady = true;
  }

  protected resetWebviewReady(): void {
    this.webviewReady = false;
  }

  setTitle(title: string): void {
    if (!this.disposed) {
      this.panel.title = title;
    }
  }

  reveal(viewColumn?: vscode.ViewColumn, preserveFocus = false): void {
    if (this.disposed) {
      return;
    }
    this.panel.reveal(viewColumn ?? this.panel.viewColumn, preserveFocus);
  }

  postMessage(message: unknown): void {
    if (this.disposed) {
      return;
    }
    void this.panel.webview.postMessage(message);
  }

  /** 仅在 Webview 完成握手后发送，返回是否已发送 */
  postMessageWhenReady(message: unknown): boolean {
    if (this.disposed || !this.webviewReady) {
      return false;
    }
    this.postMessage(message);
    return true;
  }

  /** 宿主主动关闭标签页：执行子类清理，但不触发“用户关闭”语义 */
  close(): void {
    if (this.disposed) {
      return;
    }
    this.finishDispose();
    try {
      this.onPanelDisposed("host");
    } finally {
      try {
        this.panel.dispose();
      } catch {
        // 面板可能已被 VS Code 关闭
      }
    }
  }

  private finishDispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.webviewReady = false;
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // 忽略释放异常
      }
    }
  }
}
