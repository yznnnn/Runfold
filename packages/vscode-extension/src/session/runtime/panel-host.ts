import * as vscode from "vscode";
import type { SessionSummary } from "@runfold/agent-core";
import { RunfoldPanel, type PanelDisposeReason } from "../../panels/base.ts";
import { RuntimeTabHost } from "../../panels/runtime-tab.ts";
import type { WebviewViewHost } from "../../webview-view-host";
import { SESSION_VIEW_TYPE, type SessionRuntime } from "@runfold/agent-runtime/session/runtime/session-runtime";
import { asWebviewPanel } from "../panel-adapter.ts";

export interface SessionPanelHostCallbacks {
  /** Webview 原始消息到达（已完成错误兜底的转发；消息内容由路由器运行时校验） */
  onMessage(runtime: SessionRuntime, message: unknown): void;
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

interface SessionPanelViewOptions {
  runtime: SessionRuntime;
  extensionUri: vscode.Uri;
  viewHost: WebviewViewHost;
  callbacks: SessionPanelHostCallbacks;
}

/** 会话标签页视图：只把面板壳事件转发给 SessionManager，不持有会话业务状态 */
class SessionPanel extends RunfoldPanel<unknown> {
  private readonly runtime: SessionRuntime;
  private readonly callbacks: SessionPanelHostCallbacks;

  constructor(panel: vscode.WebviewPanel, options: SessionPanelViewOptions) {
    super({
      panel,
      extensionUri: options.extensionUri,
      html: (webview) => options.viewHost.renderHtml(webview, "session", options.runtime.sessionId),
    });
    this.runtime = options.runtime;
    this.callbacks = options.callbacks;
  }

  protected override handleMessage(message: unknown): void {
    this.callbacks.onMessage(this.runtime, message);
  }

  protected override handleViewStateChange(panel: vscode.WebviewPanel): void {
    if (panel.active) {
      this.callbacks.onActive(this.runtime);
    }
  }

  protected override onPanelDisposed(_reason: PanelDisposeReason): void {
    this.callbacks.onDispose(this.runtime, this.panel);
  }
}

/**
 * 会话编辑器标签页宿主：负责 WebviewPanel 的创建、恢复挂载与标题同步，
 * 事件通过回调交回 SessionManager，不持有会话注册表与业务状态。
 */
export class SessionPanelHost {
  private readonly tabs: RuntimeTabHost;

  constructor(private readonly options: SessionPanelHostOptions) {
    this.tabs = new RuntimeTabHost(options.extensionUri);
  }

  /** 创建会话标签页并挂载运行时 */
  create(runtime: SessionRuntime): vscode.WebviewPanel {
    const panel = this.tabs.create({
      viewType: SESSION_VIEW_TYPE,
      title: "新会话",
      viewColumn: vscode.ViewColumn.Active,
      preserveFocus: false,
    });
    this.attach(runtime, panel);
    return panel;
  }

  /** 将已有标签页挂载到运行时（首次打开与序列化恢复共用） */
  attach(runtime: SessionRuntime, panel: vscode.WebviewPanel): void {
    runtime.panel = panel;
    runtime.webviewReady = false;
    new SessionPanel(panel, {
      runtime,
      extensionUri: this.options.extensionUri,
      viewHost: this.options.viewHost,
      callbacks: this.options.callbacks,
    });
  }

  reveal(runtime: SessionRuntime): void {
    const panel = asWebviewPanel(runtime.panel);
    if (panel) {
      this.tabs.reveal(panel, panel.viewColumn, false);
    }
  }

  /** 同步各会话标签页标题为会话索引中的最新标题 */
  syncTitles(runtimes: Iterable<SessionRuntime>, sessions: readonly SessionSummary[]): void {
    const summaries = new Map(sessions.map((session) => [session.id, session]));
    for (const runtime of runtimes) {
      const panel = asWebviewPanel(runtime.panel);
      if (panel) {
        panel.title = summaries.get(runtime.sessionId)?.title ?? "新会话";
      }
    }
  }
}
