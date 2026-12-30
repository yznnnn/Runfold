import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SettingsStore } from "@runfold/storage";
import { SessionManager } from "../src/session/runtime/session-manager.ts";
import { ComputerSettingsStore } from "../src/computer/settings.ts";
import { normalizeComputerSettings } from "@runfold/storage";
import { createComputerTools } from "../src/tools/computer/tools.ts";

async function createSessionManagerHarness(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-computer-perm-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { SessionStore } = await import("@runfold/storage");
  const sessionStore = new SessionStore(dataDir, "machine1", path.join(dataDir, "ws"), () => {});
  await sessionStore.init();

  const computerSessions = new Map();
  const computerManagerStub = {
    isSessionGranted: (id) => computerSessions.get(id) === true,
    clearSession: (id) => computerSessions.delete(id),
  };

  const fakeComputerClient = {
    connected: true,
    async connect() {},
    async close() {},
    async callTool() {
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  const fakeDriverManager = {
    observe: async () => fakeComputerClient.callTool(),
    performAction: async () => fakeComputerClient.callTool(),
  };
  const computerDefs = createComputerTools({ manager: fakeDriverManager, sessionId: "s" });
  const runCommandDef = {
    spec: { name: "run_command", description: "run", parameters: { type: "object", properties: {} } },
    permission: { risk: "ask", kind: "exec" },
    execute: async () => ({ ok: true, content: "" }),
  };
  const capabilities = [{ id: "computer", tools: [...computerDefs, runCommandDef] }];

  const viewHost = {
    postToRuntime() {},
    postToHistory() {},
    notifyHistory() {},
  };
  const panelHost = {
    create(runtime) {
      const handle = { active: true, dispose() {} };
      runtime.panel = handle;
      return handle;
    },
    attach() {},
    reveal() {},
    syncTitles() {},
  };
  const config = {
    provider: "mock",
    baseUrl: "https://example.invalid/v1",
    model: "mock",
    searchProvider: "off",
    supportsVision: true,
    contextWindow: 64000,
  };
  const manager = new SessionManager({
    panelHost,
    configStore: { async load() { return { config }; } },
    sessionStore,
    skillManager: { getPromptSkills: () => [] },
    log() {},
    viewHost,
    getWorkspaceRoot: () => "/runtime-workspace",
    ensureInitialized: async () => {},
    buildCapabilities: () => capabilities,
    buildSystemPrompt: () => "system",
    buildSystemPromptFromCapabilities: () => "system",
    runPrompt: async () => {},
    openContext: async () => {},
    openUrl: async () => {},
    exportHtml: async () => {},
    closeBrowserSession: async () => {},
    computerManager: computerManagerStub,
    getSources: async () => [],
    activateSource: async () => {},
    getSpeechStatus: async () => ({ installed: false, ready: false }),
    transcribeAudio: async () => {},
    media: { closeSession() {} },
  });
  return { manager, sessionStore, computerSessions };
}

test("SessionManager.authorize：会话电脑授权按 source:rule 短路且只作用于 9 个电脑动作工具", async (t) => {
  const { manager, sessionStore, computerSessions } = await createSessionManagerHarness(t);
  const s1 = sessionStore.createSessionId();
  const s2 = sessionStore.createSessionId();
  await manager.openSession(s1);
  await manager.openSession(s2);
  const runtimes = manager.listRuntimes();
  const r1 = runtimes.find((r) => r.sessionId === s1);
  const r2 = runtimes.find((r) => r.sessionId === s2);
  const modelCtx = { config: { provider: "mock", supportsVision: true, contextWindow: 64000 } };

  // 未授权时：观察工具自动放行，动作工具保守挡位询问
  const shotPerm = await manager.authorize(r1, { id: "a", toolName: "computer_screenshot", arguments: {}, summary: "截图" }, modelCtx);
  assert.deepEqual(shotPerm, { decision: "allow", source: "readonly" });
  const clickFirst = await manager.authorize(r1, { id: "b", toolName: "computer_click", arguments: { x: 1, y: 2 }, summary: "点击" }, modelCtx);
  assert.equal(clickFirst.decision, "ask");

  // 会话 s1 获得电脑授权后：9 个电脑动作全部 source:rule 放行
  computerSessions.set(s1, true);
  for (const name of [
    "computer_launch_app", "computer_bring_to_front", "computer_click", "computer_type_text",
    "computer_press_key", "computer_set_value", "computer_scroll", "computer_drag", "computer_run_steps",
  ]) {
    const res = await manager.authorize(r1, { id: name, toolName: name, arguments: {}, summary: name }, modelCtx);
    assert.equal(res.decision, "allow", name);
    assert.equal(res.source, "rule", name);
  }

  // run_command 在保守挡位下依然询问，不被电脑授权污染
  const cmd = await manager.authorize(r1, { id: "c", toolName: "run_command", arguments: { command: "dir" }, summary: "dir" }, modelCtx);
  assert.equal(cmd.decision, "ask");

  // 另一会话 s2 不受影响
  const other = await manager.authorize(r2, { id: "d", toolName: "computer_click", arguments: {}, summary: "点击" }, modelCtx);
  assert.equal(other.decision, "ask");

  // 撤销授权立即恢复询问
  computerSessions.delete(s1);
  const revoked = await manager.authorize(r1, { id: "e", toolName: "computer_click", arguments: {}, summary: "点击" }, modelCtx);
  assert.equal(revoked.decision, "ask");

  // 会话删除时清理电脑会话状态（先落盘一条用户消息让会话文件存在）
  await sessionStore.appendUser(s1, { turnId: "turn-del-1", ts: Date.now(), content: "测试删除清理" });
  computerSessions.set(s1, true);
  await manager.deleteSession(s1);
  assert.equal(computerSessions.has(s1), false);
});

test("ComputerSettingsStore 与 normalizeComputerSettings 默认关闭且读写持久化到 settings.json computer 域", async (t) => {
  assert.deepEqual(normalizeComputerSettings(undefined), { enabled: false });
  assert.deepEqual(normalizeComputerSettings(null), { enabled: false });
  assert.deepEqual(normalizeComputerSettings({ enabled: "yes" }), { enabled: false });
  assert.deepEqual(normalizeComputerSettings({ enabled: true }), { enabled: true });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-computer-settings-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const context = {
    globalStorageUri: { fsPath: dir },
    globalState: { get() { return undefined; }, async update() {} },
    secrets: { async get() { return undefined; }, async delete() {}, async store() {} },
  };
  const store = new SettingsStore(context, () => {});
  const cs = new ComputerSettingsStore(store);
  assert.equal(await cs.loadEnabled(), false);
  await cs.saveEnabled(true);
  assert.equal(await cs.loadEnabled(), true);
  const raw = JSON.parse(await fs.readFile(path.join(dir, "settings.json"), "utf8"));
  assert.deepEqual(raw.computer, { enabled: true });
});
