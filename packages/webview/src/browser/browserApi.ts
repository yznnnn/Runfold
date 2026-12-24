import type {
  BrowserPanelCommand,
  BrowserPanelEvent,
} from "../../../extension/src/browser/protocol";

interface BrowserVsCodeApi {
  postMessage(message: BrowserPanelCommand): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): BrowserVsCodeApi;

export const browserApi = acquireVsCodeApi();

export function onBrowserPanelEvent(
  listener: (event: BrowserPanelEvent) => void,
): () => void {
  const handler = (message: MessageEvent<BrowserPanelEvent>) => {
    listener(message.data);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}
