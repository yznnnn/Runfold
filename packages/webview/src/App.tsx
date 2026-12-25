import { CapabilitiesApp } from "./apps/CapabilitiesApp";
import { HistoryApp } from "./apps/HistoryApp";
import { SessionApp } from "./apps/SessionApp";
import { SettingsApp } from "./apps/SettingsApp";

export type ViewKind = "session" | "history" | "settings" | "capabilities";

export function App({ mode }: { mode: ViewKind }) {
  if (mode === "history") {
    return <HistoryApp />;
  }
  if (mode === "settings") {
    return <SettingsApp />;
  }
  if (mode === "capabilities") {
    return <CapabilitiesApp />;
  }
  return <SessionApp />;
}
