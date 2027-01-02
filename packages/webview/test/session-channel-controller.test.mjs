import test from "node:test";
import assert from "node:assert/strict";
import { SessionChannelController } from "../src/session/channel-controller.ts";
import { reducer } from "../src/state/reducer.ts";
import { INITIAL_STATE } from "../src/state/types.ts";

function setup(overrides = {}) {
  const actions = [];
  const posts = [];
  const notices = [];
  const callbacks = { loaded: 0, rejected: [] };
  let host = null;
  let rafQueue = [];
  let nextHandle = 1;
  const handles = new Map();

  const controller = new SessionChannelController({
    dispatch: (action) => {
      actions.push(action);
    },
    postMessage: (message) => posts.push(message),
    onHostStateChange: (state) => {
      host = state;
    },
    onSessionLoaded: () => {
      callbacks.loaded += 1;
    },
    onContextAdded: () => {},
    onNotice: (n) => notices.push(n),
    onPromptRejected: (r) => callbacks.rejected.push(r),
    normalizeImage: overrides.normalizeImage,
    requestFrame: (cb) => {
      const handle = nextHandle++;
      handles.set(handle, cb);
      rafQueue.push(handle);
      return handle;
    },
    cancelFrame: (handle) => {
      handles.delete(handle);
    },
  });

  const flushFrames = () => {
    const pending = rafQueue;
    rafQueue = [];
    for (const handle of pending) {
      const cb = handles.get(handle);
      handles.delete(handle);
      cb?.();
    }
  };

  return { controller, actions, posts, notices, callbacks, flushFrames, getHost: () => host };
}

test("text_delta 按 rAF 合批，非 delta 消息到达前强制先冲刷保证事件顺序", () => {
  const { controller, actions, flushFrames } = setup();
  controller.handleMessage({ type: "agent_event", event: { type: "text_delta", delta: "Hello" } });
  controller.handleMessage({ type: "agent_event", event: { type: "text_delta", delta: " world" } });
  assert.equal(actions.length, 0, "帧未触发前 delta 缓冲合并");

  controller.handleMessage({ type: "permission_mode", mode: "free" });
  assert.deepEqual(actions[0], {
    type: "agent_event",
    event: { type: "text_delta", delta: "Hello world" },
  });
  flushFrames();
  assert.equal(actions.length, 1, "已冲刷缓冲后，原 rAF 回调不会重复发送");
});

test("session_loaded 清空 contextUsage、派发 load_session 并触发外部清理回调；init 同步 busy", () => {
  const { controller, actions, callbacks, getHost } = setup();
  controller.handleMessage({
    type: "init",
    config: { searchProvider: "bing" },
    providers: [],
    busy: true,
    permissionMode: "auto",
  });
  assert.equal(getHost().permissionMode, "auto");
  assert.equal(getHost().config.searchProvider, "bing");
  assert.deepEqual(actions.at(-1), { type: "sync_busy", busy: true });

  controller.handleMessage({ type: "context_usage", usage: { used: 100 } });
  assert.equal(getHost().contextUsage.used, 100);
  controller.handleMessage({ type: "session_loaded", sessionId: "s1", events: [] });
  assert.equal(getHost().contextUsage, null);
  assert.equal(callbacks.loaded, 1);
});

test("normalize_image_request 成功与失败都通过 postMessage 回执原 requestId", async () => {
  const { controller, posts } = setup({
    normalizeImage: async (_data, name) => ({ dataUrl: "data:image/png;base64,OK", name, width: 10, height: 20 }),
  });
  controller.handleMessage({ type: "normalize_image_request", requestId: "r1", dataUrl: "x", name: "a.png" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(posts[0], {
    type: "normalize_image_response",
    requestId: "r1",
    image: { dataUrl: "data:image/png;base64,OK", name: "a.png", width: 10, height: 20 },
  });

  const failing = setup({
    normalizeImage: async () => {
      throw new Error("decode bad");
    },
  });
  failing.controller.handleMessage({ type: "normalize_image_request", requestId: "r2", dataUrl: "x", name: "a.png" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(failing.posts[0], { type: "normalize_image_response", requestId: "r2", error: "decode bad" });
});
