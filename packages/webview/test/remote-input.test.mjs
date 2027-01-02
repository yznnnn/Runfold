import test from "node:test";
import assert from "node:assert/strict";
import {
  PointerGestureTracker,
  collectModifiers,
  isPrintableTextKey,
  pointerButton,
} from "../src/shared/input-gestures.ts";
import { createRemoteInputBridge } from "../src/shared/input-bridge.ts";
import { mapClientPointToFrame } from "../src/shared/frame-canvas.ts";

test("pointerButton 与多击/节流状态机符合 Browser/Computer 既有规则", () => {
  assert.equal(pointerButton(0), "left");
  assert.equal(pointerButton(1), "middle");
  assert.equal(pointerButton(2), "right");

  const tracker = new PointerGestureTracker();
  assert.equal(tracker.shouldSendMove(100), true);
  assert.equal(tracker.shouldSendMove(110), false);
  assert.equal(tracker.shouldSendMove(116), true);

  tracker.pointerDown = true;
  assert.equal(tracker.shouldSendMove(117), true);

  assert.equal(tracker.nextClickCount("left", 10, 10, 1000), 1);
  assert.equal(tracker.nextClickCount("left", 12, 13, 1200), 2);
  assert.equal(tracker.nextClickCount("left", 11, 11, 1400), 3);
  assert.equal(tracker.nextClickCount("left", 10, 10, 1600), 3);
  assert.equal(tracker.nextClickCount("left", 10, 10, 2200), 1);
});

test("组合键修饰符收集与可打印字符判定", () => {
  assert.deepEqual(collectModifiers({ altKey: true, ctrlKey: false, metaKey: true, shiftKey: true }), ["Alt", "Meta", "Shift"]);
  assert.equal(isPrintableTextKey("a", []), true);
  assert.equal(isPrintableTextKey("A", ["Shift"]), true);
  assert.equal(isPrintableTextKey("a", ["Control"]), false);
  assert.equal(isPrintableTextKey("Backspace", []), false);
});

function makeBridge(extra = {}) {
  const posted = [];
  const listeners = new Map();
  const overlay = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type, fn) => {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };
  const input = { value: "", focus() {}, blur() {} };
  let takeover = true;
  const bridge = createRemoteInputBridge({
    isTakeover: () => takeover,
    mapPointer: (x, y) => ({ x: x * 2, y: y * 2 }),
    overlayRef: { current: overlay },
    hiddenInputRef: { current: input },
    post: (msg) => posted.push(msg),
    ...extra,
  });
  return { bridge, posted, listeners, input, setTakeover: (v) => (takeover = v) };
}

function pointerEvent(overrides = {}) {
  return {
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
    clientX: 10,
    clientY: 20,
    button: 0,
    pointerId: 1,
    currentTarget: {
      captures: [],
      setPointerCapture(id) {
        this.captures.push(id);
      },
      releasePointerCapture() {},
    },
    ...overrides,
  };
}

test("Browser 模式 pointerdown 先发 move 再发 down，普通字符交给文本输入", () => {
  const { bridge, posted, input } = makeBridge({ sendMoveBeforeDown: true });
  bridge.overlayProps.onPointerDown(pointerEvent());
  assert.deepEqual(posted.map((m) => m.action), ["move", "down"]);
  assert.equal(posted[0].x, 20);
  assert.equal(posted[0].y, 40);

  posted.length = 0;
  let prevented = false;
  bridge.hiddenInputProps.onKeyDown({
    preventDefault: () => (prevented = true),
    key: "a",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    nativeEvent: { isComposing: false, keyCode: 65 },
  });
  assert.equal(prevented, false);
  assert.equal(posted.length, 0);

  bridge.hiddenInputProps.onKeyDown({
    preventDefault: () => (prevented = true),
    key: "a",
    altKey: false,
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    nativeEvent: { isComposing: false, keyCode: 65 },
  });
  assert.equal(prevented, true);
  assert.deepEqual(posted[0], { type: "key", key: "a", modifiers: ["Control"] });

  input.value = "你好";
  bridge.hiddenInputProps.onInput({ nativeEvent: { isComposing: false }, currentTarget: input });
  assert.equal(input.value, "");
  assert.deepEqual(posted.at(-1), { type: "text", text: "你好" });
});

test("Computer 默认模式只发 down，滚轮与接管关闭守卫正确", () => {
  const { bridge, posted, listeners, setTakeover } = makeBridge();
  bridge.overlayProps.onPointerDown(pointerEvent());
  assert.deepEqual(posted.map((m) => m.action), ["down"]);

  posted.length = 0;
  const detach = bridge.attachWheel({ addEventListener: (t, f) => listeners.set(t, f), removeEventListener: () => {} });
  const wheelEvent = { clientX: 5, clientY: 6, deltaX: 0, deltaY: 100, prevented: false, preventDefault() { this.prevented = true; } };
  listeners.get("wheel")(wheelEvent);
  assert.equal(wheelEvent.prevented, true);
  assert.deepEqual(posted, [{ type: "wheel", deltaX: 0, deltaY: 100, x: 10, y: 12 }]);

  setTakeover(false);
  posted.length = 0;
  bridge.overlayProps.onPointerDown(pointerEvent());
  assert.equal(posted.length, 0);
  detach();
});

test("mapClientPointToFrame：requireFrame 区分无帧退化与空值，边缘坐标钳制正确", () => {
  const rect = { left: 100, top: 50, width: 400, height: 400 };
  assert.equal(mapClientPointToFrame(120, 70, rect, null, { requireFrame: true }), null);
  assert.deepEqual(mapClientPointToFrame(120, 70, rect, null, { requireFrame: false }), { x: 20, y: 20 });
  const clamped = mapClientPointToFrame(10, 600, rect, { width: 800, height: 200 }, { requireFrame: true });
  assert.deepEqual(clamped, { x: 0, y: 200 });
});
