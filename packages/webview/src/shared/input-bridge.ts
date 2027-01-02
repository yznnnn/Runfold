import {
  PointerGestureTracker,
  collectModifiers,
  drainHiddenInputValue,
  isPrintableTextKey,
  pointerButton,
  shouldIgnoreKeyDown,
  type ModifierKey,
  type PointerButtonName,
} from "./input-gestures";

export type RemoteInputCommand =
  | { type: "mouse"; action: "move" | "down" | "up"; x: number; y: number; button?: PointerButtonName; clickCount?: number }
  | { type: "wheel"; deltaX: number; deltaY: number; x: number; y: number }
  | { type: "key"; key: string; modifiers?: ModifierKey[] }
  | { type: "text"; text: string };

interface LikePointerEvent {
  preventDefault(): void;
  clientX: number;
  clientY: number;
  button: number;
  pointerId: number;
  currentTarget: {
    setPointerCapture(pointerId: number): void;
    releasePointerCapture(pointerId: number): void;
  };
}

interface LikeMouseEvent {
  preventDefault(): void;
}

interface LikeKeyEvent {
  preventDefault(): void;
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  nativeEvent: { isComposing?: boolean; keyCode?: number };
}

interface LikeFormEvent {
  nativeEvent: { isComposing?: boolean };
  currentTarget: { value: string };
}

interface LikeCompositionEvent {
  currentTarget: { value: string };
}

interface LikeClipboardEvent {
  preventDefault(): void;
  clipboardData: { getData(format: string): string };
}

export interface RemoteInputBridgeOptions {
  isTakeover: () => boolean;
  mapPointer: (clientX: number, clientY: number) => { x: number; y: number } | null;
  overlayRef: { current: HTMLElement | null };
  hiddenInputRef: { current: HTMLTextAreaElement | null };
  post: (command: RemoteInputCommand) => void;
  /** Browser 在 down 前先补发一次 move（兼容 hover 位置），Computer 直接发 down */
  sendMoveBeforeDown?: boolean;
  /** 移动事件携带的按钮（Browser 取实际按键，Computer 固定 left） */
  buttonOnMove?: (eventButton: number) => PointerButtonName;
}

/**
 * 远端画面人工接管的输入桥处理器集合（纯 TS，不依赖 React）：
 * 统一鼠标节流、多击判定、滚轮拦截、修饰键与输入法组合保护逻辑。
 */
export function createRemoteInputBridge(options: RemoteInputBridgeOptions) {
  const tracker = new PointerGestureTracker();
  const {
    isTakeover,
    mapPointer,
    overlayRef,
    hiddenInputRef,
    post,
    sendMoveBeforeDown = false,
    buttonOnMove = (button) => pointerButton(button),
  } = options;

  return {
    syncTakeover(takeover: boolean): void {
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
        tracker.reset();
      }
    },

    attachWheel(overlay: HTMLElement): () => void {
      const onWheel = (event: WheelEvent) => {
        if (!isTakeover()) {
          return;
        }
        event.preventDefault();
        const mapped = mapPointer(event.clientX, event.clientY);
        if (!mapped) {
          return;
        }
        post({ type: "wheel", deltaX: event.deltaX, deltaY: event.deltaY, x: mapped.x, y: mapped.y });
      };
      overlay.addEventListener("wheel", onWheel, { passive: false });
      return () => overlay.removeEventListener("wheel", onWheel);
    },

    overlayProps: {
      onPointerDown(event: LikePointerEvent): void {
        if (!isTakeover()) return;
        event.preventDefault();
        hiddenInputRef.current?.focus();
        const mapped = mapPointer(event.clientX, event.clientY);
        if (!mapped) return;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // 指针捕获失败不影响后续事件
        }
        tracker.pointerDown = true;
        const button = pointerButton(event.button);
        const clickCount = tracker.nextClickCount(button, mapped.x, mapped.y, performance.now());
        if (sendMoveBeforeDown) {
          post({ type: "mouse", action: "move", x: mapped.x, y: mapped.y, button, clickCount });
        }
        post({ type: "mouse", action: "down", x: mapped.x, y: mapped.y, button, clickCount });
      },

      onPointerMove(event: LikePointerEvent): void {
        if (!isTakeover()) return;
        if (!tracker.shouldSendMove(performance.now())) return;
        const mapped = mapPointer(event.clientX, event.clientY);
        if (!mapped) return;
        post({
          type: "mouse",
          action: "move",
          x: mapped.x,
          y: mapped.y,
          button: buttonOnMove(event.button),
          clickCount: 1,
        });
      },

      onPointerUp(event: LikePointerEvent): void {
        if (!isTakeover()) return;
        event.preventDefault();
        tracker.pointerDown = false;
        const mapped = mapPointer(event.clientX, event.clientY);
        if (!mapped) return;
        post({
          type: "mouse",
          action: "up",
          x: mapped.x,
          y: mapped.y,
          button: pointerButton(event.button),
          clickCount: tracker.currentClickCount(),
        });
        try {
          event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
          // 忽略释放指针捕获失败
        }
      },

      onContextMenu(event: LikeMouseEvent): void {
        if (isTakeover()) {
          event.preventDefault();
        }
      },
    },

    hiddenInputProps: {
      onKeyDown(event: LikeKeyEvent): void {
        if (!isTakeover()) return;
        if (
          shouldIgnoreKeyDown(
            {
              isComposing: Boolean(event.nativeEvent.isComposing),
              key: event.key,
              keyCode: event.nativeEvent.keyCode ?? 0,
            },
            tracker.composing,
          )
        ) {
          return;
        }
        const modifiers = collectModifiers(event);
        if (isPrintableTextKey(event.key, modifiers)) {
          return;
        }
        event.preventDefault();
        post({ type: "key", key: event.key, modifiers });
      },

      onInput(event: LikeFormEvent): void {
        if (!isTakeover()) return;
        const text = drainHiddenInputValue(
          event.currentTarget,
          tracker.composing || Boolean(event.nativeEvent.isComposing),
        );
        if (text) {
          post({ type: "text", text });
        }
      },

      onCompositionStart(): void {
        tracker.composing = true;
      },

      onCompositionEnd(event: LikeCompositionEvent): void {
        tracker.composing = false;
        const text = drainHiddenInputValue(event.currentTarget, false);
        if (isTakeover() && text) {
          post({ type: "text", text });
        }
      },

      onPaste(event: LikeClipboardEvent): void {
        if (!isTakeover()) return;
        event.preventDefault();
        const text = event.clipboardData.getData("text");
        if (text) {
          post({ type: "text", text });
        }
      },
    },
  };
}
