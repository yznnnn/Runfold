import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionStore } from "@runfold/storage";
import { SessionManager } from "../src/session/runtime/session-manager.ts";

async function createManagerHarness(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "runfold-session-manager-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionStore = new SessionStore(dataDir, "machine1", path.join(dataDir, "ws"), () => {});
  await sessionStore.init();

  const toRuntimeMessages = [];
  const toHistoryMessages = [];
  const historyNotices = [];
  const closedMediaSessions = [];
  const closedBrowserSessions = [];
  const panelCalls = { create: 0, attach: 0, reveal: 0, syncTitles: 0 };
  const panels = [];

  const viewHost = {
    postToRuntime(_runtime, message) {
      toRuntimeMessages.push(message);
    },
    postToHistory(message) {
      toHistoryMessages.push(message);
    },
    notifyHistory(level, message) {
      historyNotices.push({ level, message });
    },
  };

  const panelHost = {
    create(runtime) {
      panelCalls.create += 1;
      const handle = { active: true, disposed: false, dispose() { this.disposed = true; } };
      panels.push(handle);
      runtime.panel = handle;
      return handle;
    },
    attach(runtime, panel) {
      panelCalls.attach += 1;
      runtime.panel = panel;
    },
    reveal() {
      panelCalls.reveal += 1;
    },
    syncTitles() {
      panelCalls.syncTitles += 1;
    },
  };

  let manager;
  const config = {
    provider: "mock",
    baseUrl: "https://example.invalid/v1",
    model: "mock",
    searchProvider: "off",
    supportsVision: true,
    contextWindow: 64000,
  };
  manager = new SessionManager({
    panelHost,
    configStore: { async load() { return { config }; } },
    sessionStore,
    skillManager: { getPromptSkills: () => [] },
    log() {},
    viewHost,
    getWorkspaceRoot: () => "/runtime-workspace",
    ensureInitialized: async () => {},
    buildCapabilities: () => [],
    buildSystemPrompt: () => "system",
    buildSystemPromptFromCapabilities: () => "system",
    runPrompt: async () => {},
    openContext: async () => {},
    openUrl: async () => {},
    exportHtml: async () => {},
    closeBrowserSession: async (id) => { closedBrowserSessions.push(id); },
    getSources: async () => [],
    activateSource: async () => {},
    getSpeechStatus: async () => ({ installed: false, ready: false }),
    transcribeAudio: async () => {},
    media: { closeSession: (id) => closedMediaSessions.push(id) },
  });

  return {
    manager,
    sessionStore,
    panels,
    panelCalls,
    toRuntimeMessages,
    toHistoryMessages,
    historyNotices,
    closedMediaSessions,
    closedBrowserSessions,
  };
}

test("SessionManager 通过端口打开、聚焦、挂起上下文与广播会话列表", async (t) => {
  const h = await createManagerHarness(t);
  const id = h.sessionStore.createSessionId();

  await h.manager.openSession(id);
  assert.equal(h.manager.listRuntimes().length, 1);
  assert.equal(h.panelCalls.create, 1);
  const runtime = h.manager.listRuntimes()[0];

  const context = { kind: "file", path: "src/a.ts" };
  assert.equal(h.manager.postContext(runtime, { kind: "file", path: "  " }), false);
  assert.deepEqual(runtime.pendingContexts, []);
  assert.equal(h.manager.postContext(runtime, context), true);
  assert.deepEqual(runtime.pendingContexts, [context]);
  runtime.webviewReady = true;
  h.manager.postContext(runtime, { kind: "file", path: "src/b.ts" });
  assert.ok(h.toRuntimeMessages.some((message) => message.type === "context_added"));

  await h.manager.openSession(id);
  assert.equal(h.panelCalls.reveal, 1, "已挂载面板再次打开时只聚焦");
  assert.equal(h.manager.listRuntimes().length, 1);
  assert.ok(h.toHistoryMessages.some((message) => message.type === "session_list"));

  await h.manager.openSession("invalid/session");
  assert.equal(h.historyNotices.at(-1).message, "非法的会话标识");
});

test("SessionManager 恢复会话视图与关闭视图清理由端口回调驱动", async (t) => {
  const h = await createManagerHarness(t);
  const id = h.sessionStore.createSessionId();
  const revived = { active: true, disposed: false, dispose() { this.disposed = true; } };

  await h.manager.reviveSessionPanel(revived, id);
  assert.equal(h.panelCalls.attach, 1);
  const runtime = h.manager.listRuntimes()[0];
  assert.equal(runtime.panel, revived);

  runtime.busy = true;
  const controller = new AbortController();
  runtime.abortController = controller;
  h.manager.handlePanelDispose(runtime, revived);
  assert.equal(runtime.panel, undefined);
  assert.equal(runtime.webviewReady, false);
  assert.equal(controller.signal.aborted, true);
  assert.ok(h.manager.listRuntimes().includes(runtime), "忙时先保留运行时直至收尾");

  runtime.busy = false;
  h.manager.releaseRuntime(runtime);
  assert.equal(h.manager.listRuntimes().length, 0);
  assert.deepEqual(h.closedMediaSessions, [id]);
});

test("SessionManager 删除会话拒绝忙态运行并在空闲后清理存储和关联资源", async (t) => {
  const h = await createManagerHarness(t);
  const id = h.sessionStore.createSessionId();
  await h.sessionStore.appendUser(id, { turnId: "t1", ts: Date.now(), content: "已持久化的消息" });
  await h.manager.openSession(id);
  const runtime = h.manager.listRuntimes()[0];
  const handle = h.panels[0];

  runtime.busy = true;
  await h.manager.deleteSession(id);
  assert.equal(h.manager.listRuntimes().length, 1);
  assert.ok(h.historyNotices.some((n) => n.message.includes("正在运行")));

  runtime.busy = false;
  await h.manager.deleteSession(id);
  assert.equal(h.manager.listRuntimes().length, 0);
  assert.equal(handle.disposed, true);
  assert.deepEqual(h.closedMediaSessions, [id]);
  assert.deepEqual(h.closedBrowserSessions, [id]);
});
