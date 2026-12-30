import type {
  BrowserPanelCommand,
  BrowserPanelEvent,
} from "@runfold/protocol";
import { getHostChannel } from "../channel";

interface BrowserVsCodeApi {
  postMessage(message: BrowserPanelCommand): void;
  getState(): unknown;
  setState(state: unknown): void;
}

export const browserApi: BrowserVsCodeApi = {
  postMessage: (message) => getHostChannel().postMessage(message),
  getState: () => getHostChannel().getState(),
  setState: (state) => getHostChannel().setState(state),
};

export function onBrowserPanelEvent(
  listener: (event: BrowserPanelEvent) => void,
): () => void {
  const handler = (message: MessageEvent<BrowserPanelEvent>) => {
    listener(message.data);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}
