import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeActionOverlayPoint,
  desktopToImagePoint,
  imageToDesktopPoint,
  parseDesktopObservation,
  readImageDimensions,
} from "../src/computer/coordinates.ts";
import {
  DesktopFrameStreamer,
  DISPLAY_FRAME_ARGS,
  computeAdaptiveIntervalMs,
} from "../src/computer/frame-streamer.ts";
import { ComputerPanelInputMapper } from "../src/computer/panel-input.ts";
import { ComputerDriverManager } from "../src/computer/driver-manager.ts";

function makeFakeJpegResult(w, h, sw, sh) {
  // 最小带 SOF0 的 JPEG 头（仅供尺寸解析测试，不解码像素）
  const bytes = Buffer.alloc(22, 0);
  bytes[0] = 0xff; bytes[1] = 0xd8; bytes[2] = 0xff; bytes[3] = 0xc0;
  bytes[4] = 0x00; bytes[5] = 0x11; bytes[6] = 8;
  bytes.writeUInt16BE(h, 7);
  bytes.writeUInt16BE(w, 9);
  return {
    content: [
      { type: "text", text: `Desktop screenshot ${w}x${h} (screen ${sw}x${sh})` },
      { type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" },
    ],
    structuredContent: { screenshot_width: w, screenshot_height: h, screen_width: sw, screen_height: sh },
  };
}

async function createPhase2Harness(t, opts = {}, modelImpl) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-cua-p2-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const modelClients = [];
  const captureClients = [];
  const makeClient = (isCapture) => {
    const state = { connected: false };
    const client = {
      isCapture,
      calls: [],
      closeCalls: 0,
      get connected() { return state.connected; },
      async connect() { state.connected = true; return []; },
      async close() { client.closeCalls += 1; state.connected = false; },
      async callTool(name, args, options) {
        client.calls.push({ name, args, options });
        if (isCapture) {
          return makeFakeJpegResult(1400, 788, 1920, 1080);
        }
        if (modelImpl) {
          return modelImpl({ client, name, args, options });
        }
        return { content: [{ type: "text", text: '{"ok":true}' }], structuredContent: { ok: true } };
      },
    };
    (isCapture ? captureClients : modelClients).push(client);
    return client;
  };

  const manager = new ComputerDriverManager({
    globalStorageDir: tmp,
    log: () => {},
    clientFactory: () => makeClient(false),
    captureClientFactory: () => makeClient(true),
    ensureInstalledImpl: async () => path.join(tmp, "cua-driver.exe"),
    streamerIntervalMs: 25,
    ...opts,
  });
  t.after(() => manager.dispose());
  return { manager, modelClients, captureClients };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("坐标映射：JPEG 头解析与 100%/125%/150% DPI 及不同截图缩放换算一致", () => {
  assert.deepEqual(readImageDimensions(Buffer.from(makeFakeJpegResult(1400, 788, 1920, 1080).content[1].data, "base64")), { width: 1400, height: 788 });
  const parsed = parseDesktopObservation(makeFakeJpegResult(1400, 788, 1920, 1080));
  assert.deepEqual(parsed.geometry, { imageWidth: 1400, imageHeight: 788, screenWidth: 1920, screenHeight: 1080 });

  // 100% 缩放（1366 长边）
  const g100 = { imageWidth: 1366, imageHeight: 768, screenWidth: 1920, screenHeight: 1080 };
  assert.deepEqual(imageToDesktopPoint(683, 384, g100), { x: 960, y: 540 });
  // 越界坐标钳制在屏幕范围
  assert.deepEqual(imageToDesktopPoint(-50, 9999, g100), { x: 0, y: 1080 });

  // 125% DPI 场景（物理桌面原生坐标 2560×1440，图像 1280×720）
  const g125 = { imageWidth: 1280, imageHeight: 720, screenWidth: 2560, screenHeight: 1440 };
  assert.deepEqual(imageToDesktopPoint(640, 360, g125), { x: 1280, y: 720 });
  for (const p of [{ x: 123.4, y: 567.8 }, { x: 1000, y: 300 }]) {
    const d = imageToDesktopPoint(p.x, p.y, g125);
    const back = desktopToImagePoint(d.x, d.y, g125);
    assert.ok(Math.abs(back.x - p.x) <= 1 && Math.abs(back.y - p.y) <= 1);
  }

  // 150% DPI 场景（物理坐标 2880×1620，非整数缩放比图像 1400×788）
  const g150 = { imageWidth: 1400, imageHeight: 788, screenWidth: 2880, screenHeight: 1620 };
  const d150 = imageToDesktopPoint(350, 197, g150);
  assert.deepEqual(d150, { x: 720, y: 405 });

  // 模型动作光圈提示：模型截图 1365×768 上的点换算到投影帧像素，无坐标时仅标签
  const overlay = computeActionOverlayPoint(
    { x: 683, y: 384 },
    { imageWidth: 1365, imageHeight: 768, screenWidth: 1920, screenHeight: 1080 },
    { imageWidth: 1400, imageHeight: 788, screenWidth: 1920, screenHeight: 1080 },
  );
  assert.ok(overlay && Math.abs(overlay.x - 700) < 1 && Math.abs(overlay.y - 394) < 1);
  assert.equal(computeActionOverlayPoint({ element_token: "s:1" }, undefined, g100), undefined);
});

test("接管输入映射：点击在抬起时下发无按键残留、支持拖拽/双击/滚轮/组合键/中文文本", () => {
  const mapper = new ComputerPanelInputMapper();
  const geo = { imageWidth: 1400, imageHeight: 788, screenWidth: 1920, screenHeight: 1080 };

  // 未按下直接 move -> hover foreground 桌面目标
  const move = mapper.map({ type: "mouse", action: "move", x: 700, y: 394 }, geo);
  assert.equal(move.length, 1);
  assert.equal(move[0].tool, "hover");
  assert.deepEqual(move[0].args, { x: 960, y: 540, target: { kind: "desktop", display_id: "primary" }, delivery_mode: "foreground" });

  // down 不下发 click，up 同点下发一次 click；不残留按下状态
  assert.deepEqual(mapper.map({ type: "mouse", action: "down", x: 700, y: 394, button: "right" }, geo), []);
  const up = mapper.map({ type: "mouse", action: "up", x: 701, y: 395, button: "right", clickCount: 1 }, geo);
  assert.equal(up[0].tool, "click");
  assert.equal(up[0].args.button, "right");
  assert.equal(up[0].args.count, 1);
  assert.deepEqual(mapper.map({ type: "mouse", action: "up", x: 700, y: 394 }, geo).length, 1, "无 down 的孤立 up 也退化为安全 click 而非残留按下");

  // 拖拽映射为一次 drag，且不触发 click
  mapper.map({ type: "mouse", action: "down", x: 100, y: 100 }, geo);
  const drag = mapper.map({ type: "mouse", action: "up", x: 500, y: 400 }, geo);
  assert.equal(drag.length, 1);
  assert.equal(drag[0].tool, "drag");
  assert.equal(drag[0].args.from_x, Math.round((100 * 1920) / 1400));
  assert.equal(drag[0].args.to_x, Math.round((500 * 1920) / 1400));

  // 滚轮方向与步数、组合键修饰键名转换、文本 literal
  assert.equal(mapper.map({ type: "wheel", deltaX: 0, deltaY: -240, x: 0, y: 0 }, geo)[0].args.direction, "up");
  assert.equal(mapper.map({ type: "wheel", deltaX: -20, deltaY: 0, x: 0, y: 0 }, geo)[0].args.direction, "left");
  assert.equal(mapper.map({ type: "wheel", deltaX: 0, deltaY: 0, x: 0, y: 0 }, geo).length, 0);
  const key = mapper.map({ type: "key", key: "a", modifiers: ["Control", "Shift"] }, geo);
  assert.equal(key[0].tool, "press_key");
  assert.equal(key[0].args.key, "a");
  assert.deepEqual(key[0].args.modifiers, ["ctrl", "shift"]);
  assert.equal(mapper.map({ type: "key", key: "Control" }, geo).length, 0);
  assert.equal(mapper.map({ type: "key", key: "Enter" }, geo)[0].args.key, "enter");
  const text = mapper.map({ type: "text", text: "中文 mixed 123" }, geo);
  assert.deepEqual(text[0].args.text, "中文 mixed 123");
  assert.equal(text[0].args.literal, true);
});

test("DesktopFrameStreamer：限帧串行取帧不重叠、kick 立即补帧、连续失败阈值自动停止", async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const frames = [];
  const streamer = new DesktopFrameStreamer({
    intervalMs: 80,
    capture: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      calls += 1;
      return makeFakeJpegResult(1400, 788, 1920, 1080);
    },
    onFrame: (f) => frames.push(f),
  });
  streamer.start();
  await wait(200);
  assert.ok(frames.length >= 2, "持续推流产生多帧");
  assert.equal(maxActive, 1, "capture 不重叠执行");
  assert.equal(frames[0].seq, 1);
  assert.ok(DISPLAY_FRAME_ARGS.display_only === true && DISPLAY_FRAME_ARGS.screenshot_format === "jpeg");

  // kick 唤醒 80ms 间隔立即补帧
  const beforeKick = calls;
  streamer.kick();
  await wait(30);
  assert.ok(calls > beforeKick, "kick 立即触发一帧");

  streamer.stop();
  await streamer.whenIdle();
  const afterStop = calls;
  await wait(120);
  assert.equal(calls, afterStop, "stop 后不再取帧");
  assert.equal(streamer.running, false);

  // 连续失败阈值停止
  let fatalMessage = "";
  let errCount = 0;
  const failing = new DesktopFrameStreamer({
    intervalMs: 5,
    maxConsecutiveErrors: 3,
    capture: async () => {
      throw new Error("capture failed");
    },
    onFrame: () => assert.fail("失败流不应产生帧"),
    onError: () => { errCount += 1; },
    onFatalError: (msg) => { fatalMessage = msg; },
  });
  failing.start();
  await failing.whenIdle();
  assert.equal(errCount, 3);
  assert.match(fatalMessage, /连续 3 次取帧失败/);
  assert.equal(failing.running, false);
});

test("自适应均衡：按面板宽度×DPR 匹配帧宽（960–1920 钳制）与活跃期/空闲期动态间隔", async (t) => {
  // 纯函数：接管中或 3 秒活跃窗口内用短间隔，否则用空闲间隔
  assert.equal(computeAdaptiveIntervalMs({ idleIntervalMs: 200, activeIntervalMs: 45, takeover: true, activeUntil: 0, now: 1000 }), 45);
  assert.equal(computeAdaptiveIntervalMs({ idleIntervalMs: 200, activeIntervalMs: 45, takeover: false, activeUntil: 1200, now: 1000 }), 45);
  assert.equal(computeAdaptiveIntervalMs({ idleIntervalMs: 200, activeIntervalMs: 45, takeover: false, activeUntil: 1200, now: 1300 }), 200);

  const h = await createPhase2Harness(t, { activeStreamerIntervalMs: 10 });
  // 面板宽度 900px、DPR 2 -> 期望帧宽 1800
  h.manager.setProjectionViewport(900, 600, 2);
  await h.manager.setStreamingActive(true);
  await wait(80);
  let captureCalls = h.captureClients.flatMap((c) => c.calls).filter((c) => c.name === "get_desktop_state");
  assert.ok(captureCalls.length > 0);
  assert.equal(captureCalls.at(-1).args.max_image_dimension, 1800);
  assert.equal(captureCalls.at(-1).args.screenshot_quality, 72);
  assert.equal(captureCalls.at(-1).args.display_only, true);

  // 小面板钳到 960，超大面板钳到 1920
  h.manager.setProjectionViewport(500, 400, 1);
  assert.equal(h.manager.frameMaxDimension, 960);
  h.manager.setProjectionViewport(2000, 1200, 2);
  assert.equal(h.manager.frameMaxDimension, 1920);
  h.manager.setProjectionViewport(1100, 620, 1);
  assert.equal(h.manager.frameMaxDimension, 1100);
});

test("投影生命周期：未打开时零取帧开销、专用连接独立推流、关闭投影只关取帧连接不影响模型连接", async (t) => {
  const h = await createPhase2Harness(t);
  const events = [];
  const unsub = h.manager.onComputerPanelEvent((e) => events.push(e));
  t.after(unsub);

  // 未打开投影：模型动作正常执行，不创建任何取帧进程
  const r0 = await h.manager.performAction("click", { x: 10, y: 20 }, { sessionId: "s1" });
  assert.equal(r0.isError, undefined);
  assert.equal(h.captureClients.length, 0);

  await h.manager.setStreamingActive(true);
  await wait(120);
  const frames1 = events.filter((e) => e.type === "frame");
  assert.ok(frames1.length >= 2, "开启后收到实时 JPEG 帧");
  assert.ok(
    events.some((e) => e.type === "state" && e.status === "streaming" && e.screenWidth === 1920 && e.message === "实时画面"),
    "首帧到达后推送带桌面尺寸与实时画面文案的 state 事件",
  );
  assert.equal(frames1[0].width, 1400);
  assert.equal(frames1[0].height, 788);
  assert.equal(h.captureClients.length, 1, "只使用一个独立取帧连接");
  assert.equal(h.modelClients.length, 1);
  assert.notEqual(h.captureClients[0], h.modelClients[0]);

  // 模型动作期间推流并行，并发出 action start/done 事件
  await h.manager.performAction("type_text", { text: "hi" }, { sessionId: "s1" });
  const actionEvents = events.filter((e) => e.type === "action");
  assert.ok(actionEvents.some((e) => e.status === "start") && actionEvents.some((e) => e.status === "done"));

  // 隐藏暂停推流（帧数不再增长），模型动作仍可执行
  await h.manager.setStreamingActive(false);
  await wait(80);
  const frameCountPaused = events.filter((e) => e.type === "frame").length;
  await wait(80);
  assert.equal(events.filter((e) => e.type === "frame").length, frameCountPaused);
  assert.equal((await h.manager.performAction("click", { x: 1, y: 1 }, { sessionId: "s1" })).isError, undefined);

  // 关闭投影：关闭取帧连接，模型连接保持打开可继续调用
  await h.manager.setStreamingActive(true);
  await wait(50);
  await h.manager.closeProjection();
  assert.ok(h.captureClients[0].closeCalls > 0, "取帧子进程已关闭");
  assert.equal(h.modelClients[0].closeCalls, 0, "模型控制连接未受影响");
  assert.equal((await h.manager.performAction("click", { x: 2, y: 2 }, { sessionId: "s1" })).isError, undefined);
});

test("接管与交还状态机：接管拒绝 AI 动作、用户输入仅接管期下发、交还后强制先截图", async (t) => {
  const h = await createPhase2Harness(t);
  const events = [];
  t.after(h.manager.onComputerPanelEvent((e) => events.push(e)));

  await h.manager.setStreamingActive(true);
  await wait(60);
  await h.manager.handleUserInput({ type: "text", text: "未接管不应下发" });
  await wait(40);
  const nonTakeoverUserCalls = h.modelClients.flatMap((c) => c.calls).filter((c) => c.args.text === "未接管不应下发");
  assert.equal(nonTakeoverUserCalls.length, 0, "非接管态用户输入被忽略");

  h.manager.setTakeover(true);
  assert.equal(h.manager.isTakeover(), true);
  assert.ok(events.some((e) => e.type === "state" && e.status === "takeover" && e.takeover === true));

  const aiDuringTakeover = await h.manager.performAction("click", { x: 100, y: 100 }, { sessionId: "s1" });
  assert.equal(aiDuringTakeover.isError, true);
  assert.match(aiDuringTakeover.content[0].text, /手动接管桌面/);

  // 接管期间用户鼠标点击与中文文本输入下发到桌面
  await h.manager.handleUserInput({ type: "mouse", action: "down", x: 700, y: 394 });
  await h.manager.handleUserInput({ type: "mouse", action: "up", x: 700, y: 394 });
  await h.manager.handleUserInput({ type: "text", text: "接管中文输入" });
  await wait(100);
  const userCalls = h.modelClients.flatMap((c) => c.calls);
  assert.ok(userCalls.some((c) => c.name === "click" && c.args.delivery_mode === "foreground"));
  assert.ok(userCalls.some((c) => c.name === "type_text" && c.args.text === "接管中文输入"));

  // 交还 AI：必须先重新截图，computer_list_apps 不算桌面重观察
  h.manager.setTakeover(false);
  assert.equal(h.manager.isTakeover(), false);
  await h.manager.observe("list_apps", {}, { sessionId: "s1" });
  const blindAction = await h.manager.performAction("click", { x: 10, y: 10 }, { sessionId: "s1" });
  assert.equal(blindAction.isError, true);
  assert.match(blindAction.content[0].text, /computer_screenshot/);

  const shot = await h.manager.observe("get_desktop_state", { screenshot_format: "png" }, { sessionId: "s1" });
  assert.equal(shot.isError, undefined);
  const afterShot = await h.manager.performAction("click", { x: 10, y: 10 }, { sessionId: "s1" });
  assert.equal(afterShot.isError, undefined, "截图重观察后动作恢复执行");
});

test("接管与停止电脑控制中止在途模型动作并释放互斥锁与授权", async (t) => {
  const h = await createPhase2Harness(t, {}, ({ options }) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ content: [{ type: "text", text: "slow done" }] }), 3000);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("操作已中止"), { name: "AbortError" }));
      }, { once: true });
    }),
  );
  // 先给一个正常授权会话拿到 grant（用短任务 manager 不易，直接走 performAction 慢任务）
  const pending = h.manager.performAction("run_steps", { steps: [{ tool: "click", args: { x: 1, y: 2 } }] }, { sessionId: "slow-session" });
  await wait(60);
  assert.equal(h.manager.isSessionGranted("slow-session"), true);
  assert.equal(h.manager.getStatus().activeSessionId, "slow-session");

  h.manager.stopComputerControl();
  const res = await pending;
  assert.equal(res.isError, true);
  assert.equal(h.manager.isSessionGranted("slow-session"), false, "停止后授权被撤销");
  assert.equal(h.manager.getStatus().activeSessionId, undefined, "互斥锁已释放");

  // 接管也中止在途模型调用
  const p2 = h.manager.performAction("click", { x: 1, y: 2 }, { sessionId: "s2" });
  await wait(40);
  h.manager.setTakeover(true);
  const r2 = await p2;
  assert.equal(r2.isError, true);
});
