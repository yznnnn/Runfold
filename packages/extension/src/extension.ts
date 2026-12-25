import * as vscode from "vscode";
import { BROWSER_VIEW_TYPE } from "./browser/panel";
import { ExtensionCoordinator } from "./extension-coordinator";
import { SESSION_VIEW_TYPE } from "./session-manager";
import { isSafeFileId } from "./storage";
import {
  CAPABILITIES_VIEW_TYPE,
  HISTORY_VIEW_TYPE,
  SETTINGS_VIEW_TYPE,
  WebviewViewProvider,
} from "./webview-view-host";

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Native Agent POC");
  const coordinator = new ExtensionCoordinator(context, output);
  const webviewOptions = { webviewOptions: { retainContextWhenHidden: true } };
  void coordinator.restoreCopilotChatOnStartup().catch((error) => {
    output.appendLine(
      `[config] 恢复 Copilot Chat 设置失败：${error instanceof Error ? error.message : String(error)}`,
    );
  });

  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider(
      HISTORY_VIEW_TYPE,
      new WebviewViewProvider(coordinator.webviewViewHost, "history"),
      webviewOptions,
    ),
    vscode.window.registerWebviewViewProvider(
      SETTINGS_VIEW_TYPE,
      new WebviewViewProvider(coordinator.webviewViewHost, "settings"),
      webviewOptions,
    ),
    vscode.window.registerWebviewViewProvider(
      CAPABILITIES_VIEW_TYPE,
      new WebviewViewProvider(coordinator.webviewViewHost, "capabilities"),
      webviewOptions,
    ),
    { dispose: () => coordinator.dispose() },
    vscode.window.registerWebviewPanelSerializer(SESSION_VIEW_TYPE, {
      deserializeWebviewPanel: async (panel, state) => {
        const sessionId = (state as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sessionId !== "string" || !isSafeFileId(sessionId)) {
          panel.dispose();
          return;
        }
        await coordinator.reviveSessionPanel(panel, sessionId);
      },
    }),
    vscode.window.registerWebviewPanelSerializer(BROWSER_VIEW_TYPE, {
      deserializeWebviewPanel: async (panel, state) => {
        const sessionId = (state as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sessionId !== "string" || !isSafeFileId(sessionId)) {
          panel.dispose();
          return;
        }
        coordinator.reviveBrowserPanel(panel, sessionId);
      },
    }),
    vscode.commands.registerCommand("nativeAgent.newSession", () => {
      void coordinator.createNewSession();
    }),
    vscode.commands.registerCommand("nativeAgent.openBrowser", () => {
      void coordinator.openManualBrowser();
    }),
    vscode.commands.registerCommand("nativeAgent.addFileContext", (uri?: vscode.Uri) => {
      void coordinator.addFileContext(uri);
    }),
    vscode.commands.registerCommand("nativeAgent.addSelectionContext", () => {
      void coordinator.addSelectionContext();
    }),
    vscode.commands.registerCommand("nativeAgent.openSettings", async () => {
      await vscode.commands
        .executeCommand("nativeAgent.settings.focus")
        .then(undefined, () => undefined);
    }),
  );

  output.appendLine(
    process.env.NATIVE_AGENT_DEBUG_PROMPT === "1"
      ? "Native Agent POC activated. [debug] NATIVE_AGENT_DEBUG_PROMPT=1：每次模型请求将输出系统提示词。"
      : "Native Agent POC activated.",
  );
}

export function deactivate(): void {
  // 资源通过 context.subscriptions 释放
}
