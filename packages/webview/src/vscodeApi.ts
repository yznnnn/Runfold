import type { WebviewToExtensionMessage } from "@runfold/protocol";
import { getHostChannel } from "./channel";

export interface VsCodeApi {
  postMessage(message: WebviewToExtensionMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

export const vscode: VsCodeApi = {
  postMessage: (message) => getHostChannel().postMessage(message),
  getState: () => getHostChannel().getState(),
  setState: (state) => getHostChannel().setState(state),
};
