export type ModifierKey = "Alt" | "Control" | "Meta" | "Shift";
export type PointerButtonName = "left" | "middle" | "right";

const MOUSE_MOVE_THROTTLE_MS = 16;
const MULTI_CLICK_INTERVAL_MS = 400;
const MULTI_CLICK_RADIUS_PX = 6;
const MODIFIER_KEYS = ["Shift", "Control", "Alt", "Meta"] as const;

export function pointerButton(button: number): PointerButtonName {
  if (button === 1) {
    return "middle";
  }
  if (button === 2) {
    return "right";
  }
  return "left";
}

export function collectModifiers(input: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): ModifierKey[] {
  const modifiers: ModifierKey[] = [];
  if (input.altKey) modifiers.push("Alt");
  if (input.ctrlKey) modifiers.push("Control");
  if (input.metaKey) modifiers.push("Meta");
  if (input.shiftKey) modifiers.push("Shift");
  return modifiers;
}

/** 普通字符（仅含 Shift 修饰）交给隐藏 textarea 的 input 事件发送文本 */
export function isPrintableTextKey(key: string, modifiers: readonly ModifierKey[]): boolean {
  return key.length === 1 && modifiers.every((modifier) => modifier === "Shift");
}

/** 键盘 down 是否应忽略（输入法组合中、Process 键 229 或纯修饰键按下） */
export function shouldIgnoreKeyDown(
  input: { isComposing: boolean; key: string; keyCode: number },
  composing: boolean,
): boolean {
  if (input.isComposing || composing || input.key === "Process" || input.keyCode === 229) {
    return true;
  }
  return (MODIFIER_KEYS as readonly string[]).includes(input.key);
}

/** 非组合输入态下读取并清空隐藏输入框内容 */
export function drainHiddenInputValue(target: { value: string }, composing: boolean): string {
  if (composing) {
    return "";
  }
  const text = target.value;
  target.value = "";
  return text;
}

/** 指针手势状态机：节流、多击计数与按下/输入法状态追踪（Browser / Computer 输入桥共用） */
export class PointerGestureTracker {
  pointerDown = false;
  composing = false;
  private lastMoveAt = 0;
  private clickState = { time: 0, x: 0, y: 0, count: 0 };

  reset(): void {
    this.composing = false;
    this.pointerDown = false;
  }

  shouldSendMove(now: number): boolean {
    if (!this.pointerDown && now - this.lastMoveAt < MOUSE_MOVE_THROTTLE_MS) {
      return false;
    }
    this.lastMoveAt = now;
    return true;
  }

  nextClickCount(button: PointerButtonName, x: number, y: number, now: number): number {
    const previous = this.clickState;
    const clickCount =
      button === "left" &&
      now - previous.time < MULTI_CLICK_INTERVAL_MS &&
      Math.hypot(x - previous.x, y - previous.y) < MULTI_CLICK_RADIUS_PX
        ? Math.min(3, previous.count + 1)
        : 1;
    this.clickState = { time: now, x, y, count: clickCount };
    return clickCount;
  }

  currentClickCount(): number {
    return Math.max(1, this.clickState.count);
  }
}
