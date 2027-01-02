import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from "@runfold/protocol";
import { createTypedChannel, type TypedChannelApi } from "./channel";

export interface VsCodeApi {
  postMessage(message: WebviewToExtensionMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

export const mainChannel = createTypedChannel<WebviewToExtensionMessage, ExtensionToWebviewMessage>();

const api: TypedChannelApi<WebviewToExtensionMessage> = mainChannel.api;

export const vscode: VsCodeApi = api;
