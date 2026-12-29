import { createRoot } from "react-dom/client";
import { ComputerView } from "./ComputerView";
import { computerApi } from "./computerApi";
import "./computer.css";

const container = document.getElementById("root");
if (container) {
  computerApi.setState({ view: "computer" });
  createRoot(container).render(<ComputerView />);
}
