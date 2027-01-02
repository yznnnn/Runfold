import type { BrowserPanelCommand, BrowserPanelEvent } from "@runfold/protocol";
import { createTypedChannel } from "../channel";

const browserChannel = createTypedChannel<BrowserPanelCommand, BrowserPanelEvent>();

export const browserApi = browserChannel.api;

export function onBrowserPanelEvent(listener: (event: BrowserPanelEvent) => void): () => void {
  return browserChannel.onEvent(listener);
}
