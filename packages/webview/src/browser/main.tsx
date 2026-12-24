import { createRoot } from "react-dom/client";
import { BrowserView } from "./BrowserView";
import "./browser.css";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<BrowserView />);
}
