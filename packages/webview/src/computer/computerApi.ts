import type { ComputerPanelCommand, ComputerPanelEvent } from "@runfold/protocol";
import { getHostChannel } from "../channel";

interface ComputerVsCodeApi {
  postMessage(message: ComputerPanelCommand): void;
  getState(): unknown;
  setState(state: unknown): void;
}

export const computerApi: ComputerVsCodeApi = {
  postMessage: (message) => getHostChannel().postMessage(message),
  getState: () => getHostChannel().getState(),
  setState: (state) => getHostChannel().setState(state),
};

export function onComputerPanelEvent(
  listener: (event: ComputerPanelEvent) => void,
): () => void {
  const handler = (message: MessageEvent<ComputerPanelEvent>) => {
    listener(message.data);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}
