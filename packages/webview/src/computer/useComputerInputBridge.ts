import {
  useEffect,
  useRef,
  type ClipboardEvent,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import type { ComputerPanelCommand } from "@runfold/protocol";
import { computerApi } from "./computerApi";

const MOUSE_MOVE_THROTTLE_MS = 16;

type Modifier = "Alt" | "Control" | "Meta" | "Shift";

function pointerButton(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

/** 人工接管输入桥：接管开启时由隐藏 textarea 承接键盘、中文输入法组合与粘贴 */
export function useComputerInputBridge(
  takeover: boolean,
  mapPointer: (clientX: number, clientY: number) => { x: number; y: number } | null,
  overlayRef: RefObject<HTMLDivElement | null>,
  hiddenInputRef: RefObject<HTMLTextAreaElement | null>,
) {
  const composingRef = useRef(false);
  const pointerDownRef = useRef(false);
  const lastMoveAtRef = useRef(0);
  const clickStateRef = useRef({ time: 0, x: 0, y: 0, count: 0 });

  useEffect(() => {
    const input = hiddenInputRef.current;
    if (!input) return;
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
    if (!overlay || !takeover) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const mapped = mapPointer(event.clientX, event.clientY);
      if (!mapped) return;
      computerApi.postMessage({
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

  const post = (message: ComputerPanelCommand): void => {
    computerApi.postMessage(message);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!takeover) return;
    event.preventDefault();
    hiddenInputRef.current?.focus();
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获失败不影响后续事件
    }
    pointerDownRef.current = true;
    const button = pointerButton(event.button);
    const now = performance.now();
    const prev = clickStateRef.current;
    const clickCount =
      button === "left" && now - prev.time < 400 && Math.hypot(mapped.x - prev.x, mapped.y - prev.y) < 6
        ? Math.min(3, prev.count + 1)
        : 1;
    clickStateRef.current = { time: now, x: mapped.x, y: mapped.y, count: clickCount };
    post({ type: "mouse", action: "down", x: mapped.x, y: mapped.y, button, clickCount });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!takeover) return;
    const now = performance.now();
    if (!pointerDownRef.current && now - lastMoveAtRef.current < MOUSE_MOVE_THROTTLE_MS) return;
    lastMoveAtRef.current = now;
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) return;
    post({ type: "mouse", action: "move", x: mapped.x, y: mapped.y, button: "left", clickCount: 1 });
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!takeover) return;
    event.preventDefault();
    pointerDownRef.current = false;
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) return;
    post({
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
      // 忽略释放失败
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!takeover) return;
    const native = event.nativeEvent;
    if (native.isComposing || composingRef.current || event.key === "Process" || native.keyCode === 229) {
      return;
    }
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
      // 修饰键按下态不单独发（组合键在下一次非修饰键事件里携带 modifiers）
      return;
    }
    const modifiers: Modifier[] = [];
    if (event.altKey) modifiers.push("Alt");
    if (event.ctrlKey) modifiers.push("Control");
    if (event.metaKey) modifiers.push("Meta");
    if (event.shiftKey) modifiers.push("Shift");
    const printable = event.key.length === 1;
    const onlyShift = modifiers.every((modifier) => modifier === "Shift");
    if (printable && onlyShift) {
      // 交给隐藏 textarea 的 input 事件作为文本统一发送，保留大小写与符号
      return;
    }
    event.preventDefault();
    post({ type: "key", key: event.key, modifiers });
  };

  const onInput = (event: FormEvent<HTMLTextAreaElement>) => {
    if (!takeover || composingRef.current) return;
    if ((event.nativeEvent as InputEvent).isComposing) return;
    const target = event.currentTarget;
    const text = target.value;
    target.value = "";
    if (text) post({ type: "text", text });
  };

  const onCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    const target = event.currentTarget;
    const text = target.value;
    target.value = "";
    if (takeover && text) post({ type: "text", text });
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!takeover) return;
    event.preventDefault();
    const text = event.clipboardData.getData("text");
    if (text) post({ type: "text", text });
  };

  return {
    overlayProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
        if (takeover) event.preventDefault();
      },
    },
    hiddenInputProps: {
      onKeyDown,
      onInput,
      onCompositionStart: () => {
        composingRef.current = true;
      },
      onCompositionEnd,
      onPaste,
    },
  };
}
