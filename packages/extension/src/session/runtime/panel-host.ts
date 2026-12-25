import * as vscode from "vscode";
import type { SessionSummary } from "@native-agent/agent-core";
import type { WebviewToExtensionMessage } from "@native-agent/protocol";
import type { WebviewViewHost } from "../../webview-view-host";
import { SESSION_VIEW_TYPE, type SessionRuntime } from "./session-runtime";

export interface SessionPanelHostCallbacks {
  /** Webview 消息到达（已完成错误兜底的转发） */
  onMessage(runtime: SessionRuntime, message: WebviewToExtensionMessage): void;
  /** 标签页被用户关闭 */
  onDispose(runtime: SessionRuntime, panel: vscode.WebviewPanel): void;
  /** 标签页被激活 */
  onActive(runtime: SessionRuntime): void;
}

export interface SessionPanelHostOptions {
  extensionUri: vscode.Uri;
  viewHost: WebviewViewHost;
  callbacks: SessionPanelHostCallbacks;
}

/**
 * 会话编辑器标签页宿主：负责 WebviewPanel 的创建、恢复挂载与标题同步，
 * 事件通过回调交回 SessionManager，不持有会话注册表与业务状态。
 */
export class SessionPanelHost {
  constructor(private readonly options: SessionPanelHostOptions) {}

  /** 创建会话标签页并挂载运行时 */
  create(runtime: SessionRuntime): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(
      SESSION_VIEW_TYPE,
      "新会话",
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
        retainContextWhenHidden: true,
      },
    );
    this.attach(runtime, panel);
    return panel;
  }

  /** 将已有标签页挂载到运行时（首次打开与序列化恢复共用） */
  attach(runtime: SessionRuntime, panel: vscode.WebviewPanel): void {
    runtime.panel = panel;
    runtime.webviewReady = false;
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
    };
    // 标签页图标按 `<img>` 方式渲染，currentColor 会退化为黑色，需按深浅主题分别提供显式颜色
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.options.extensionUri, "assets", "agent-light.svg"),
      dark: vscode.Uri.joinPath(this.options.extensionUri, "assets", "agent-dark.svg"),
    };
    panel.webview.html = this.options.viewHost.renderHtml(
      panel.webview,
      "session",
      runtime.sessionId,
    );
    runtime.panelDisposables = [
      panel.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
        this.options.callbacks.onMessage(runtime, message);
      }),
      panel.onDidDispose(() => {
        this.options.callbacks.onDispose(runtime, panel);
      }),
      panel.onDidChangeViewState((event) => {
        if (event.webviewPanel.active) {
          this.options.callbacks.onActive(runtime);
        }
      }),
    ];
  }

  reveal(runtime: SessionRuntime): void {
    runtime.panel?.reveal(runtime.panel.viewColumn, false);
  }

  /** 同步各会话标签页标题为会话索引中的最新标题 */
  syncTitles(runtimes: Iterable<SessionRuntime>, sessions: readonly SessionSummary[]): void {
    const summaries = new Map(sessions.map((session) => [session.id, session]));
    for (const runtime of runtimes) {
      if (!runtime.panel) {
        continue;
      }
      runtime.panel.title = summaries.get(runtime.sessionId)?.title ?? "新会话";
    }
  }
}
