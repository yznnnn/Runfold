import type { ComputerPanelCommand, ComputerPanelEvent } from "@runfold/protocol";

interface ComputerVsCodeApi {
  postMessage(message: ComputerPanelCommand): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): ComputerVsCodeApi;

export const computerApi = acquireVsCodeApi();

export function onComputerPanelEvent(
  listener: (event: ComputerPanelEvent) => void,
): () => void {
  const handler = (message: MessageEvent<ComputerPanelEvent>) => {
    listener(message.data);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}
