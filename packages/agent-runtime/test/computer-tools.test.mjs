import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ComputerDriverManager } from "../src/computer/driver-manager.ts";
import { createComputerTools, mapComputerToolArgs } from "../src/tools/computer/tools.ts";
import { computerToolSpecs } from "../src/tools/computer/specs.ts";
import { resolveComputerCapability } from "../src/tools/computer/index.ts";
import { buildToolInventory } from "../src/tools/inventory.ts";

async function createHarness(t, options = {}, callToolImpl) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-cua-mgr-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const clients = [];
  const clientFactory = () => {
    const state = { connected: false };
    const client = {
      calls: [],
      closeCalls: 0,
      connectCalls: 0,
      get connected() {
        return state.connected;
      },
      disconnect() {
        state.connected = false;
      },
      async connect() {
        client.connectCalls += 1;
        state.connected = true;
        return [];
      },
      async close() {
        client.closeCalls += 1;
        state.connected = false;
      },
      async callTool(name, args, callOptions) {
        client.calls.push({ name, args, options: callOptions });
        if (callToolImpl) {
          return callToolImpl({ client, name, args, options: callOptions });
        }
        return { content: [{ type: "text", text: JSON.stringify({ effect: "confirmed" }) }] };
      },
    };
    clients.push(client);
    return client;
  };

  const manager = new ComputerDriverManager({
    globalStorageDir: tmp,
    log: () => {},
    clientFactory,
    ensureInstalledImpl: async () => path.join(tmp, "releases", "0.88.0-windows-x86_64", "cua-driver.exe"),
    ...options,
  });
  t.after(() => manager.dispose());
  return { manager, clients, tmp };
}

const ctxFor = (id = "c1") => ({ env: {}, interaction: {}, permissionGate: {}, callId: id });

test("只暴露 13 个白名单 computer_* 工具，观察类 read、动作类 ask，无高危工具", async (t) => {
  assert.equal(computerToolSpecs.length, 13);
  const names = computerToolSpecs.map((s) => s.name);
  for (const forbidden of ["kill_app", "clipboard_read", "clipboard_write", "get_config", "set_config", "start_recording"]) {
    assert.equal(names.includes(`computer_${forbidden}`), false);
  }
  const h = await createHarness(t);
  const defs = createComputerTools({ manager: h.manager, sessionId: "s1" });
  assert.equal(defs.length, 13);
  for (const def of defs) {
    const isObs = ["computer_list_apps", "computer_list_windows", "computer_screenshot", "computer_window_state"].includes(def.spec.name);
    assert.equal(def.permission.risk, isObs ? "read" : "ask");
    if (!isObs) {
      const desc = def.describeApproval({ x: 10, y: 20 });
      assert.match(desc.summary, /本会话桌面控制权限/);
    }
  }
});

test("参数映射：统一 target / modifiers 拆分，默认前台策略与白名单裁剪正确", () => {
  const click = mapComputerToolArgs("computer_click", {
    x: 100,
    y: 200,
    modifiers: ["ctrl"],
    scope: "window",
    pid: 999,
    screenshot_out_file: "C:/bad.png",
    debug_image_out: "C:/debug.png",
  });
  assert.equal(click.upstreamTool, "click");
  assert.deepEqual(click.args.target, { kind: "desktop", display_id: "primary" });
  assert.deepEqual(click.args.modifier, ["ctrl"]);
  assert.equal(click.args.modifiers, undefined);
  assert.equal(click.args.scope, undefined);
  assert.equal(click.args.pid, undefined);
  assert.equal(click.args.screenshot_out_file, undefined);
  assert.equal(click.args.debug_image_out, undefined);
  assert.equal(click.args.count, 1);

  const tokenClick = mapComputerToolArgs("computer_click", { element_token: "s1:2" });
  assert.equal(tokenClick.args.element_token, "s1:2");
  assert.equal(tokenClick.args.target, undefined);
  assert.throws(() => mapComputerToolArgs("computer_click", { x: 1 }), /element_token/);

  const key = mapComputerToolArgs("computer_press_key", { key: "v", modifiers: ["ctrl"] });
  assert.deepEqual(key.args.modifiers, ["ctrl"]);
  assert.equal(key.args.modifier, undefined);

  const ws = mapComputerToolArgs("computer_window_state", {
    target: { kind: "window", pid: 42, window_id: 7 },
    max_elements: 999,
    screenshot_out_file: "x",
  });
  assert.equal(ws.upstreamTool, "get_window_state");
  assert.equal(ws.args.pid, 42);
  assert.equal(ws.args.window_id, 7);
  assert.equal(ws.args.target, undefined);
  assert.equal(ws.args.max_depth, 12);
  assert.equal(ws.args.max_elements, 500);
  assert.equal(ws.args.screenshot_format, "png");
  assert.throws(() => mapComputerToolArgs("computer_window_state", { target: { kind: "window", pid: 42 } }), /window_id/);
  assert.throws(() => mapComputerToolArgs("computer_window_state", { target: { kind: "desktop" } }), /window/);

  const front = mapComputerToolArgs("computer_bring_to_front", { target: { kind: "window", pid: 42, window_id: 8 } });
  assert.deepEqual(front.args, { pid: 42, window_id: 8 });

  const shot = mapComputerToolArgs("computer_screenshot", {});
  assert.deepEqual(shot.args, { screenshot_format: "png", max_image_dimension: 1366 });

  assert.throws(() => mapComputerToolArgs("computer_launch_app", {}), /至少提供/);
  assert.deepEqual(mapComputerToolArgs("computer_launch_app", { name: "calc" }).args, {
    start_minimized: false,
    name: "calc",
  });

  assert.equal(mapComputerToolArgs("computer_type_text", { text: "你好" }).args.literal, true);
  assert.throws(() => mapComputerToolArgs("computer_set_value", { value: "x" }), /element_token/);
  assert.throws(() => mapComputerToolArgs("computer_scroll", { direction: "down" }), /element_token 或 target/);
  const drag = mapComputerToolArgs("computer_drag", { from_x: 1, from_y: 2, to_x: 3, to_y: 4, modifiers: ["shift"] });
  assert.deepEqual(drag.args.target, { kind: "desktop", display_id: "primary" });
  assert.deepEqual(drag.args.modifier, ["shift"]);

  assert.throws(() => mapComputerToolArgs("computer_run_steps", { steps: [] }), /1–8/);
  assert.throws(
    () => mapComputerToolArgs("computer_run_steps", { steps: Array.from({ length: 9 }, () => ({ tool: "click", args: { x: 1, y: 2 } })) }),
    /1–8/,
  );
  assert.throws(() => mapComputerToolArgs("computer_run_steps", { steps: [{ tool: "kill_app", args: {} }] }), /枚举/);
  const batch = mapComputerToolArgs("computer_run_steps", {
    steps: [
      { tool: "click", args: { x: 10, y: 20, modifiers: ["alt"], screenshot_out_file: "evil" } },
      { tool: "type_text", args: { text: "abc", clipboard_read: true } },
    ],
  });
  assert.deepEqual(batch.args.observe, { include_screenshot: true, max_elements: 150 });
  assert.equal(batch.atomicUnits, 2);
  assert.deepEqual(batch.args.steps[0].args.modifier, ["alt"]);
  assert.equal(batch.args.steps[0].args.modifiers, undefined);
  assert.equal(batch.args.steps[0].args.screenshot_out_file, undefined);
  assert.equal(batch.args.steps[0].args.target, undefined);
  assert.equal(batch.args.steps[1].args.clipboard_read, undefined);

  const batchNoShot = mapComputerToolArgs("computer_run_steps", {
    steps: [{ tool: "press_key", args: { key: "enter" } }],
    include_screenshot: false,
  });
  assert.equal(batchNoShot.args.observe.include_screenshot, false);
});

test("工具执行透传 images、注入 session 标签，并处理视觉警告 / stale token / unverifiable", async (t) => {
  const h = await createHarness(t, {}, async () => ({
    content: [
      { type: "text", text: '{"ok":true,"snapshot_id":"s2"}' },
      { type: "image", data: "AAAABBBB", mimeType: "image/png" },
    ],
  }));
  const shotTool = createComputerTools({ manager: h.manager, sessionId: "sess-1234", supportsVision: false })
    .find((x) => x.spec.name === "computer_screenshot");
  const shotResult = await shotTool.execute({}, ctxFor());
  assert.equal(shotResult.ok, true);
  assert.equal(shotResult.images?.[0]?.dataUrl, "data:image/png;base64,AAAABBBB");
  assert.match(shotResult.content, /supportsVision=false/);
  assert.equal(h.clients[0].calls[0].args.session, "runfold-sess-1234");

  const hStale = await createHarness(t, {}, async () => ({
    isError: true,
    content: [{ type: "text", text: 'error: stale_element_token "s1:3"' }],
  }));
  const clickTool = createComputerTools({ manager: hStale.manager, sessionId: "s" }).find((x) => x.spec.name === "computer_click");
  const stale = await clickTool.execute({ element_token: "s1:3" }, ctxFor());
  assert.equal(stale.ok, false);
  assert.match(stale.content, /computer_window_state/);
  assert.equal(hStale.manager.isSessionGranted("s"), true);

  const hUnver = await createHarness(t, {}, async () => ({
    content: [{ type: "text", text: '{"effect":"unverifiable"}' }],
  }));
  const pressTool = createComputerTools({ manager: hUnver.manager, sessionId: "s" }).find((x) => x.spec.name === "computer_press_key");
  const unver = await pressTool.execute({ key: "enter" }, ctxFor());
  assert.equal(unver.ok, false);
  assert.match(unver.content, /不要直接重复点击/);
});

test("互斥锁拦截第二个会话抢占；撤销首个会话授权会中止在途调用并释放锁", async (t) => {
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const h = await createHarness(t, {}, async ({ options }) => {
    notifyStarted();
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error("操作已中止"), { name: "AbortError" }));
      options?.signal?.addEventListener("abort", onAbort, { once: true });
    });
    return { content: [{ type: "text", text: "unreachable" }] };
  });

  const pA = h.manager.performAction("click", { x: 1, y: 2 }, { sessionId: "sessionA" });
  await started;

  const bBlocked = await h.manager.performAction("click", { x: 3, y: 4 }, { sessionId: "sessionB" });
  assert.equal(bBlocked.isError, true);
  assert.match(bBlocked.content[0].text, /另一个会话控制/);
  assert.equal(h.clients[0].calls.length, 1, "会话 B 的动作不会下发给驱动");

  h.manager.revokeSessionGrant("sessionA");
  const aResult = await pA;
  assert.equal(aResult.isError, true);
  assert.equal(h.manager.isSessionGranted("sessionA"), false);

  // 在 ensureClient / 驱动连接建立前立即撤销：在途取消信号必须拦截后续动作下发（防启动窗口期穿透）
  const callsBeforeB = h.clients.reduce((sum, c) => sum + c.calls.length, 0);
  const bPending = h.manager.performAction("click", { x: 3, y: 4 }, { sessionId: "sessionB" });
  h.manager.revokeSessionGrant("sessionB");
  const bResult = await bPending;
  assert.equal(bResult.isError, true, "连接建立窗口期内的撤销必须在实际下发动作前拦截");
  assert.equal(h.clients.reduce((sum, c) => sum + c.calls.length, 0), callsBeforeB);
});

test("动作预算按回合拦截超频/超步数调用，换回合（新 AbortSignal）后重置", async (t) => {
  const h = await createHarness(t, { maxActionCalls: 2, maxAtomicActions: 3 });
  const turn1 = new AbortController().signal;
  const r1 = await h.manager.performAction("click", {}, { sessionId: "s1", turnKey: turn1 });
  const r2 = await h.manager.performAction("click", {}, { sessionId: "s1", turnKey: turn1 });
  const r3 = await h.manager.performAction("click", {}, { sessionId: "s1", turnKey: turn1 });
  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  assert.equal(r3.isError, true);
  assert.match(r3.content[0].text, /预算上限/);

  const turn2 = new AbortController().signal;
  const nextTurn = await h.manager.performAction("click", {}, { sessionId: "s1", turnKey: turn2 });
  assert.equal(nextTurn.isError, undefined);

  const h2 = await createHarness(t, { maxActionCalls: 10, maxAtomicActions: 3 });
  const batchDenied = await h2.manager.performAction("run_steps", {}, { sessionId: "s", atomicUnits: 5 });
  assert.equal(batchDenied.isError, true);
  assert.equal(h2.clients.length, 0, "预算拒绝在拉起驱动之前生效");
});

test("超时绝不重试；进程断连后下一次调用懒重启新进程且绝不重放崩溃前动作", async (t) => {
  const hTimeout = await createHarness(t, {}, async () => {
    throw new Error("MCP 请求超时（tools/call，60000ms）");
  });
  const timeoutRes = await hTimeout.manager.performAction("click", { x: 5, y: 6 }, { sessionId: "s1" });
  assert.equal(timeoutRes.isError, true);
  assert.match(timeoutRes.content[0].text, /不要直接重复点击/);
  assert.equal(hTimeout.clients.length, 1);
  assert.equal(hTimeout.clients[0].calls.length, 1, "超时只下发一次");

  let failNext = true;
  const h2 = await createHarness(t, {}, async ({ client }) => {
    if (failNext) {
      client.disconnect();
      throw new Error("MCP 服务器已退出（code=1）");
    }
    return { content: [{ type: "text", text: "ok" }] };
  });
  const first = await h2.manager.performAction("click", { x: 5, y: 6 }, { sessionId: "s1" });
  assert.equal(first.isError, true);
  assert.equal(h2.clients.length, 1);
  assert.equal(h2.clients[0].calls.length, 1);

  failNext = false;
  const second = await h2.manager.performAction("type_text", { text: "hello" }, { sessionId: "s1" });
  assert.equal(second.isError, undefined);
  assert.equal(h2.clients.length, 2, "下一次工具调用拉起新的 MCP 子进程连接");
  assert.equal(h2.clients[0].calls.length, 1, "新连接建立时不重放崩溃前动作");
  assert.equal(h2.clients[1].calls.length, 1);
  assert.equal(h2.clients[1].calls[0].name, "type_text");
});

test("停用能力中止在途调用并关闭连接、清除授权；平台门控与能力解析一致", async (t) => {
  const h = await createHarness(t);
  await h.manager.performAction("click", { x: 1, y: 2 }, { sessionId: "s1" });
  assert.equal(h.manager.isSessionGranted("s1"), true);
  assert.equal(h.manager.getStatus().driverRunning, true);
  h.manager.setEnabled(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.manager.getStatus().driverRunning, false);
  assert.equal(h.manager.isSessionGranted("s1"), false);
  const denied = await h.manager.performAction("click", { x: 1, y: 2 }, { sessionId: "s1" });
  assert.equal(denied.isError, true);

  const fakeMgr = { getStatus: () => ({ platformSupported: false }) };
  const nonWin = resolveComputerCapability({
    computerEnabled: true,
    computerManager: fakeMgr,
    config: { supportsVision: true },
  });
  assert.equal(nonWin.enabled, false);
  assert.match(nonWin.reason, /仅支持 Windows/);
  assert.equal(nonWin.tools.length, 13);

  const off = resolveComputerCapability({
    computerEnabled: false,
    config: { supportsVision: true },
  });
  assert.equal(off.enabled, false);
  assert.ok(off.tools.every((item) => !item.enabled && item.statusText));

  const on = resolveComputerCapability({
    computerEnabled: true,
    computerManager: { getStatus: () => ({ platformSupported: true }) },
    sessionId: "s1",
    config: { supportsVision: true },
  });
  assert.equal(on.enabled, true);
  assert.equal(on.capability.tools.length, 13);
  assert.ok(on.capability.prompt.rules.some((rule) => rule.includes('load_skill("computer")')));

  // 工具清单与实际注册共用同一解析入口：包含 computer 组 13 项与风险分级
  const baseCtx = {
    config: { searchProvider: "off", supportsVision: true },
    browserEnabled: false,
    browserManager: {},
    ensureBrowserPanel: async () => {},
    officeManager: {},
    skillManager: { getCapability: () => null },
    mcpManager: { hasTool: () => false, getCapability: () => null },
    log: () => {},
  };
  const inventoryOn = buildToolInventory({ ...baseCtx, computerEnabled: true, computerManager: h.manager });
  const computerItems = inventoryOn.filter((item) => item.group === "computer");
  assert.equal(computerItems.length, 13);
  assert.ok(computerItems.every((item) => item.enabled));
  assert.equal(computerItems.filter((item) => item.risk === "ask").length, 9);
});
