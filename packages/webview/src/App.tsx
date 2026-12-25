import { HistoryApp } from "./apps/HistoryApp";
import { SessionApp } from "./apps/SessionApp";

export type ViewKind = "session" | "history";

export function App({ mode }: { mode: ViewKind }) {
  if (mode === "history") {
    return <HistoryApp />;
  }
  return <SessionApp />;
}
