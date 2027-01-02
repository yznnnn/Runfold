import type { ComputerPanelCommand, ComputerPanelEvent } from "@runfold/protocol";
import { createTypedChannel } from "../channel";

const computerChannel = createTypedChannel<ComputerPanelCommand, ComputerPanelEvent>();

export const computerApi = computerChannel.api;

export function onComputerPanelEvent(listener: (event: ComputerPanelEvent) => void): () => void {
  return computerChannel.onEvent(listener);
}
