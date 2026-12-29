import type { SessionSummary } from "@runfold/agent-core";
import type { ExtensionToWebviewMessage } from "@runfold/protocol";
import type { SessionRuntime } from "./session-runtime";

/** 会话面板句柄：运行层只关心激活状态与关闭能力，不感知 vscode.WebviewPanel。 */
export interface SessionPanelHandle {
  readonly active: boolean;
  dispose(): void;
}

/** 会话视图容器端口：由具体宿主实现标签页创建、挂载、显示与标题同步。 */
export interface SessionPanelPort {
  create(runtime: SessionRuntime): unknown;
  attach(runtime: SessionRuntime, panel: SessionPanelHandle): void;
  reveal(runtime: SessionRuntime): void;
  syncTitles(runtimes: Iterable<SessionRuntime>, sessions: readonly SessionSummary[]): void;
}

/** 跨边界消息出口：直接输出 protocol 定义的消息，由宿主决定投递到哪个面板或连接。 */
export interface SessionViewSink {
  postToRuntime(
    runtime: { panel?: SessionPanelHandle },
    message: ExtensionToWebviewMessage,
  ): void;
  postToHistory(message: ExtensionToWebviewMessage): void;
  notifyHistory(level: "info" | "error", message: string): void;
}
