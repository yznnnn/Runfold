import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const container = document.getElementById("root");
if (container) {
  const mode = container.dataset.view === "settings" ? "settings" : "chat";
  createRoot(container).render(<App mode={mode} />);
}
