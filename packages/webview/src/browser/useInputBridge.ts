import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { BrowserModifierKey, BrowserMouseButton } from "../../../extension/src/browser/protocol";
import { browserApi } from "./browserApi";

const MOUSE_MOVE_THROTTLE_MS = 16;

function pointerButton(button: number): BrowserMouseButton {
  if (button === 1) {
    return "middle";
  }
  if (button === 2) {
    return "right";
  }
  return "left";
}

export interface InputBridge {
  takeover: boolean;
  setTakeover: Dispatch<SetStateAction<boolean>>;
  overlayProps: {
    onPointerDown(event: PointerEvent<HTMLDivElement>): void;
    onPointerMove(event: PointerEvent<HTMLDivElement>): void;
    onPointerUp(event: PointerEvent<HTMLDivElement>): void;
    onPointerCancel(event: PointerEvent<HTMLDivElement>): void;
    onContextMenu(event: MouseEvent<HTMLDivElement>): void;
  };
  hiddenInputProps: {
    onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void;
    onInput(event: FormEvent<HTMLTextAreaElement>): void;
    onCompositionStart(): void;
    onCompositionEnd(event: CompositionEvent<HTMLTextAreaElement>): void;
    onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void;
  };
}

/**
 * 人工接管输入桥：把鼠标、滚轮、键盘、输入法与粘贴事件转换为 browserApi 命令，
 * 并通过隐藏 textarea 承接输入法组合。
 */
export function useInputBridge(
  mapPointer: (clientX: number, clientY: number) => { x: number; y: number } | null,
  overlayRef: RefObject<HTMLDivElement | null>,
  hiddenInputRef: RefObject<HTMLTextAreaElement | null>,
): InputBridge {
  const [takeover, setTakeover] = useState(false);
  const composingRef = useRef(false);
  const pointerDownRef = useRef(false);
  const lastMoveAtRef = useRef(0);
  const clickStateRef = useRef({ time: 0, x: 0, y: 0, count: 0 });

  useEffect(() => {
    const input = hiddenInputRef.current;
    if (!input) {
      return;
    }
    if (takeover) {
      input.value = "";
      input.focus();
    } else {
      input.blur();
      input.value = "";
      composingRef.current = false;
      pointerDownRef.current = false;
    }
  }, [takeover, hiddenInputRef]);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) {
      return;
    }
    const onWheel = (event: WheelEvent) => {
      if (!takeover) {
        return;
      }
      event.preventDefault();
      const mapped = mapPointer(event.clientX, event.clientY);
      if (!mapped) {
        return;
      }
      browserApi.postMessage({
        type: "wheel",
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        x: mapped.x,
        y: mapped.y,
      });
    };
    overlay.addEventListener("wheel", onWheel, { passive: false });
    return () => overlay.removeEventListener("wheel", onWheel);
  }, [takeover, mapPointer, overlayRef]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!takeover) {
      return;
    }
    event.preventDefault();
    hiddenInputRef.current?.focus();
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) {
      return;
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获失败不影响后续事件
    }
    pointerDownRef.current = true;
    const button = pointerButton(event.button);
    const now = performance.now();
    const previous = clickStateRef.current;
    const clickCount =
      button === "left" &&
      now - previous.time < 400 &&
      Math.hypot(mapped.x - previous.x, mapped.y - previous.y) < 6
        ? Math.min(3, previous.count + 1)
        : 1;
    clickStateRef.current = { time: now, x: mapped.x, y: mapped.y, count: clickCount };
    browserApi.postMessage({
      type: "mouse",
      action: "move",
      x: mapped.x,
      y: mapped.y,
      button,
      clickCount,
    });
    browserApi.postMessage({
      type: "mouse",
      action: "down",
      x: mapped.x,
      y: mapped.y,
      button,
      clickCount,
    });
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!takeover) {
      return;
    }
    const now = performance.now();
    if (!pointerDownRef.current && now - lastMoveAtRef.current < MOUSE_MOVE_THROTTLE_MS) {
      return;
    }
    lastMoveAtRef.current = now;
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) {
      return;
    }
    browserApi.postMessage({
      type: "mouse",
      action: "move",
      x: mapped.x,
      y: mapped.y,
      button: pointerButton(event.button),
      clickCount: 1,
    });
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!takeover) {
      return;
    }
    event.preventDefault();
    pointerDownRef.current = false;
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) {
      return;
    }
    browserApi.postMessage({
      type: "mouse",
      action: "up",
      x: mapped.x,
      y: mapped.y,
      button: pointerButton(event.button),
      clickCount: Math.max(1, clickStateRef.current.count),
    });
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略释放指针捕获失败
    }
  };

  const handleHiddenKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!takeover) {
      return;
    }
    const native = event.nativeEvent;
    if (
      native.isComposing ||
      composingRef.current ||
      event.key === "Process" ||
      native.keyCode === 229
    ) {
      return;
    }
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
      return;
    }
    const modifiers: BrowserModifierKey[] = [];
    if (event.altKey) modifiers.push("Alt");
    if (event.ctrlKey) modifiers.push("Control");
    if (event.metaKey) modifiers.push("Meta");
    if (event.shiftKey) modifiers.push("Shift");
    const printable = event.key.length === 1;
    const onlyShift = modifiers.every((modifier) => modifier === "Shift");
    if (printable && onlyShift) {
      // 普通字符交给隐藏 textarea 的 input 事件统一转发文本
      return;
    }
    event.preventDefault();
    browserApi.postMessage({ type: "key", key: event.key, modifiers });
  };

  const handleHiddenInput = (event: FormEvent<HTMLTextAreaElement>) => {
    if (!takeover || composingRef.current) {
      return;
    }
    if ((event.nativeEvent as InputEvent).isComposing) {
      return;
    }
    const target = event.currentTarget;
    const text = target.value;
    target.value = "";
    if (text) {
      browserApi.postMessage({ type: "text", text });
    }
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    const target = event.currentTarget;
    const text = target.value;
    target.value = "";
    if (takeover && text) {
      browserApi.postMessage({ type: "text", text });
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!takeover) {
      return;
    }
    event.preventDefault();
    const text = event.clipboardData.getData("text");
    if (text) {
      browserApi.postMessage({ type: "text", text });
    }
  };

  return {
    takeover,
    setTakeover,
    overlayProps: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerUp,
      onContextMenu: (event) => {
        if (takeover) {
          event.preventDefault();
        }
      },
    },
    hiddenInputProps: {
      onKeyDown: handleHiddenKeyDown,
      onInput: handleHiddenInput,
      onCompositionStart: () => {
        composingRef.current = true;
      },
      onCompositionEnd: handleCompositionEnd,
      onPaste: handlePaste,
    },
  };
}
