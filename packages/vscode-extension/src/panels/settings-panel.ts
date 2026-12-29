import * as vscode from "vscode";
import type { WebviewToExtensionMessage } from "@runfold/protocol";
import type { WebviewViewHost } from "../webview-view-host";
import { RunfoldPanel, type PanelDisposeReason } from "./base.ts";
import { RuntimeTabHost } from "./runtime-tab.ts";

export const SETTINGS_VIEW_TYPE = "runfold.settings";

interface SettingsPanelOptions {
  extensionUri: vscode.Uri;
  viewHost: WebviewViewHost;
  output: vscode.OutputChannel;
  onDispose: () => void;
}

/** 编辑器区设置面板视图：负责 Webview 握手与消息转发，业务处理复用 WebviewViewHost */
class SettingsPanelView extends RunfoldPanel<WebviewToExtensionMessage> {
  constructor(
    panel: vscode.WebviewPanel,
    private readonly options: SettingsPanelOptions,
  ) {
    super({
      panel,
      extensionUri: options.extensionUri,
      html: (webview) => options.viewHost.renderHtml(webview, "settings"),
    });
  }

  protected override handleMessage(message: WebviewToExtensionMessage): void {
    if (message?.type === "init") {
      this.markWebviewReady();
    }
    void this.options.viewHost
      .handlePanelMessage(message, (reply) => this.postMessage(reply))
      .catch((error) => {
        this.options.output.appendLine(
          `[settings] 处理消息失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  protected override onPanelDisposed(_reason: PanelDisposeReason): void {
    this.options.onDispose();
  }
}

/** 编辑器区设置面板宿主：单例标签页，重复打开时聚焦已有面板 */
export class SettingsPanelHost {
  private readonly tabs: RuntimeTabHost;
  private current?: { panel: vscode.WebviewPanel; view: SettingsPanelView };

  constructor(
    private readonly options: {
      extensionUri: vscode.Uri;
      viewHost: WebviewViewHost;
      output: vscode.OutputChannel;
    },
  ) {
    this.tabs = new RuntimeTabHost(options.extensionUri);
  }

  open(): void {
    if (this.current && !this.current.view.isDisposed) {
      this.tabs.reveal(this.current.panel);
      return;
    }
    const panel = this.tabs.create({
      viewType: SETTINGS_VIEW_TYPE,
      title: "设置",
      viewColumn: vscode.ViewColumn.Active,
      preserveFocus: false,
    });
    let view: SettingsPanelView | undefined;
    const detach = this.options.viewHost.registerSettingsSink((message) => {
      if (view && view.isWebviewReady) {
        view.postMessage(message);
      }
    });
    view = new SettingsPanelView(panel, {
      extensionUri: this.options.extensionUri,
      viewHost: this.options.viewHost,
      output: this.options.output,
      onDispose: () => {
        detach();
        if (this.current?.panel === panel) {
          this.current = undefined;
        }
      },
    });
    this.current = { panel, view };
  }

  /** 扩展停用时关闭设置面板 */
  dispose(): void {
    if (this.current && !this.current.view.isDisposed) {
      this.current.view.close();
    }
    this.current = undefined;
  }
}
