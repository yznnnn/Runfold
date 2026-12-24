import { createRoot } from "react-dom/client";
import { App, type ViewKind } from "./App";
import { vscode } from "./vscodeApi";
import "./styles.css";

const container = document.getElementById("root");
if (container) {
  const view = container.dataset.view;
  const mode: ViewKind =
    view === "settings"
      ? "settings"
      : view === "history"
        ? "history"
        : view === "capabilities"
          ? "capabilities"
          : "session";
  const sessionId = container.dataset.sessionId;
  if (sessionId) {
    // 供 WebviewPanelSerializer 恢复编辑器标签时读取会话标识
    vscode.setState({ sessionId });
  }
  createRoot(container).render(<App mode={mode} />);
}
