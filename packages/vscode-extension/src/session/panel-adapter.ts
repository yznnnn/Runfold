import type * as vscode from "vscode";
import type { SessionPanelHandle } from "@runfold/agent-runtime";

/** VS Code 宿主挂载到 SessionRuntime.panel 上的值始终是 WebviewPanel。 */
export function asWebviewPanel(
  panel: SessionPanelHandle | undefined,
): vscode.WebviewPanel | undefined {
  return panel as vscode.WebviewPanel | undefined;
}
