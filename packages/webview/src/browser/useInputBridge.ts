import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { browserApi } from "./browserApi";
import { createRemoteInputBridge } from "../shared/input-bridge";

export interface InputBridge {
  takeover: boolean;
  setTakeover: Dispatch<SetStateAction<boolean>>;
  overlayProps: ReturnType<typeof createRemoteInputBridge>["overlayProps"];
  hiddenInputProps: ReturnType<typeof createRemoteInputBridge>["hiddenInputProps"];
}

/** 浏览器画面人工接管：状态薄壳，交互状态机复用 createRemoteInputBridge */
export function useInputBridge(
  mapPointer: (clientX: number, clientY: number) => { x: number; y: number } | null,
  overlayRef: RefObject<HTMLDivElement | null>,
  hiddenInputRef: RefObject<HTMLTextAreaElement | null>,
): InputBridge {
  const [takeover, setTakeover] = useState(false);
  const takeoverRef = useRef(takeover);
  takeoverRef.current = takeover;

  const bridge = useMemo(
    () =>
      createRemoteInputBridge({
        isTakeover: () => takeoverRef.current,
        mapPointer,
        overlayRef,
        hiddenInputRef,
        post: (command) => browserApi.postMessage(command),
        sendMoveBeforeDown: true,
      }),
    [mapPointer, overlayRef, hiddenInputRef],
  );

  useEffect(() => {
    bridge.syncTakeover(takeover);
  }, [bridge, takeover]);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) {
      return;
    }
    return bridge.attachWheel(overlay);
  }, [bridge, overlayRef]);

  return {
    takeover,
    setTakeover,
    overlayProps: bridge.overlayProps,
    hiddenInputProps: bridge.hiddenInputProps,
  };
}
