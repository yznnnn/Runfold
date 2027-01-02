import test from "node:test";
import assert from "node:assert/strict";
import { createTypedChannel, onHostMessage, setHostChannel } from "../src/channel.ts";

function installWindowMock() {
  const winListeners = new Set();
  const originalWindow = globalThis.window;
  globalThis.window = {
    addEventListener(type, fn) {
      if (type === "message") winListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "message") winListeners.delete(fn);
    },
  };
  return {
    winListeners,
    emit: (data) => {
      for (const fn of [...winListeners]) fn({ data });
    },
    restore() {
      if (originalWindow === undefined) delete globalThis.window;
      else globalThis.window = originalWindow;
    },
  };
}

test("onHostMessage 全局只挂一个 window 监听、按 type 分发且随退订清理", () => {
  const mock = installWindowMock();
  try {
    const seenA = [];
    const seenB = [];
    const offA = onHostMessage("init", (m) => seenA.push(m.value));
    const offB = onHostMessage(["notice", "init"], (m) => seenB.push(m.value));

    assert.equal(mock.winListeners.size, 1, "多个订阅者共享同一个 window message 监听");

    mock.emit({ type: "init", value: 1 });
    mock.emit({ type: "notice", value: 2 });
    mock.emit({ type: "other", value: 3 });
    mock.emit("not-an-object");
    mock.emit(null);

    assert.deepEqual(seenA, [1]);
    assert.deepEqual(seenB, [1, 2]);

    offA();
    mock.emit({ type: "init", value: 4 });
    assert.deepEqual(seenA, [1], "退订后不再收到回调");
    assert.deepEqual(seenB, [1, 2, 4], "另一订阅者不受影响");

    offB();
    assert.equal(mock.winListeners.size, 0, "全部退订后移除 window 监听");
  } finally {
    mock.restore();
  }
});

test("createTypedChannel 提供统一 postMessage 转发与 onMessage 窄化订阅", () => {
  const mock = installWindowMock();
  const sent = [];
  try {
    setHostChannel({ postMessage: (m) => sent.push(m), getState: () => ({}), setState: () => {} });
    const channel = createTypedChannel();
    channel.api.postMessage({ type: "ping" });
    assert.deepEqual(sent, [{ type: "ping" }]);

    let received = null;
    const off = channel.onMessage("pong", (m) => {
      received = m;
    });
    mock.emit({ type: "pong", ok: true });
    mock.emit({ type: "other", ok: false });
    assert.deepEqual(received, { type: "pong", ok: true });
    off();
    assert.equal(mock.winListeners.size, 0);
  } finally {
    setHostChannel(undefined);
    mock.restore();
  }
});
