import * as vscode from "vscode";
import { BROWSER_VIEW_TYPE } from "./browser/panel";
import { COMPUTER_VIEW_TYPE } from "./computer/panel.ts";
import { ExtensionCoordinator } from "./extension-coordinator";
import { registerRuntimeTabSerializer } from "./panels/runtime-tab.ts";
import { SESSION_VIEW_TYPE } from "@runfold/agent-runtime";
import { isSafeFileId } from "@runfold/storage";
import { HISTORY_VIEW_TYPE, WebviewViewProvider } from "./webview-view-host";

function resolveRuntimeTabId(state: unknown): string | undefined {
  const sessionId = (state as { sessionId?: unknown } | undefined)?.sessionId;
  return typeof sessionId === "string" && isSafeFileId(sessionId) ? sessionId : undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Runfold");
  const coordinator = new ExtensionCoordinator(context, output);
  const webviewOptions = { webviewOptions: { retainContextWhenHidden: true } };
  void coordinator.restoreCopilotChatOnStartup().catch((error) => {
    output.appendLine(
      `[config] 恢复 Copilot Chat 设置失败：${error instanceof Error ? error.message : String(error)}`,
    );
  });
  void coordinator.startup().catch((error) => {
    output.appendLine(
      `[storage] 启动存储失败：${error instanceof Error ? error.message : String(error)}`,
    );
  });

  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider(
      HISTORY_VIEW_TYPE,
      new WebviewViewProvider(coordinator.webviewViewHost, "history"),
      webviewOptions,
    ),
    { dispose: () => coordinator.dispose() },
    ...coordinator.registerOfficeCustomEditors(),
    registerRuntimeTabSerializer(
      SESSION_VIEW_TYPE,
      resolveRuntimeTabId,
      (panel, sessionId) => coordinator.reviveSessionPanel(panel, sessionId),
    ),
    registerRuntimeTabSerializer(
      BROWSER_VIEW_TYPE,
      resolveRuntimeTabId,
      (panel, sessionId) => coordinator.reviveBrowserPanel(panel, sessionId),
    ),
    registerRuntimeTabSerializer(
      COMPUTER_VIEW_TYPE,
      () => "computer",
      (panel) => coordinator.reviveComputerPanel(panel),
    ),
    vscode.commands.registerCommand("runfold.newSession", () => {
      void coordinator.createNewSession();
    }),
    vscode.commands.registerCommand("runfold.openBrowser", () => {
      void coordinator.openManualBrowser();
    }),
    vscode.commands.registerCommand("runfold.openComputer", () => {
      void coordinator.openComputerPanel();
    }),
    vscode.commands.registerCommand("runfold.addFileContext", (uri?: vscode.Uri) => {
      void coordinator.addFileContext(uri);
    }),
    vscode.commands.registerCommand("runfold.addSelectionContext", () => {
      void coordinator.addSelectionContext();
    }),
    vscode.commands.registerCommand("runfold.openSettings", () => {
      void coordinator.openSettings();
    }),
  );

  output.appendLine(
    process.env.RUNFOLD_DEBUG_PROMPT === "1"
      ? "Runfold activated. [debug] RUNFOLD_DEBUG_PROMPT=1：每次模型请求将输出系统提示词。"
      : "Runfold activated.",
  );
}

export function deactivate(): void {
  // 资源通过 context.subscriptions 释放
}
