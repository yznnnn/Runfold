import { createRoot } from "react-dom/client";
import { BrowserView } from "./BrowserView";
import { browserApi } from "./browserApi";
import "../theme/tokens.css";
import "./browser.css";

const container = document.getElementById("root");
if (container) {
  const sessionId = container.dataset.sessionId;
  if (sessionId) {
    // 供 WebviewPanelSerializer 恢复浏览器投影标签时读取会话标识
    browserApi.setState({ sessionId });
  }
  createRoot(container).render(<BrowserView />);
}
