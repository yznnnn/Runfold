import { useEffect, useMemo, useRef, type RefObject } from "react";
import { computerApi } from "./computerApi";
import { createRemoteInputBridge } from "../shared/input-bridge";

/** 电脑画面人工接管：状态薄壳，交互状态机复用 createRemoteInputBridge */
export function useComputerInputBridge(
  takeover: boolean,
  mapPointer: (clientX: number, clientY: number) => { x: number; y: number } | null,
  overlayRef: RefObject<HTMLDivElement | null>,
  hiddenInputRef: RefObject<HTMLTextAreaElement | null>,
) {
  const takeoverRef = useRef(takeover);
  takeoverRef.current = takeover;

  const bridge = useMemo(
    () =>
      createRemoteInputBridge({
        isTakeover: () => takeoverRef.current,
        mapPointer,
        overlayRef,
        hiddenInputRef,
        post: (command) => computerApi.postMessage(command),
      }),
    [mapPointer, overlayRef, hiddenInputRef],
  );

  useEffect(() => {
    bridge.syncTakeover(takeover);
  }, [bridge, takeover]);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay || !takeover) {
      return;
    }
    return bridge.attachWheel(overlay);
  }, [bridge, overlayRef, takeover]);

  return {
    overlayProps: bridge.overlayProps,
    hiddenInputProps: bridge.hiddenInputProps,
  };
}
