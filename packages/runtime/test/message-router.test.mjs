import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionMessageRouter } from "../src/session/runtime/message-router.ts";

function createRouter() {
  const calls = {
    runs: [],
    approvals: [],
    questions: [],
    images: [],
    urls: [],
    transcriptions: [],
    media: [],
    logs: [],
    posted: [],
  };
  const router = new SessionMessageRouter({
    viewHost: {
      postToRuntime(_runtime, message) {
        calls.posted.push(message);
      },
    },
    configStore: { load: async () => ({ config: {} }) },
    sessionStore: { loadSession: async () => null, getSessionDetails: async () => ({}) },
    skillManager: { getPromptSkills: () => [] },
    interactions: {
      resolveApproval(_runtime, requestId, approved) {
        calls.approvals.push({ requestId, approved });
      },
      resolveQuestion(_runtime, requestId, response) {
        calls.questions.push({ requestId, response });
      },
      resolveImageNormalization(_runtime, message) {
        calls.images.push(message);
      },
      rejectAllApprovals() {},
      rejectAllQuestions() {},
      rejectAllImageRequests() {},
    },
    media: {
      mode: "extension",
      startVoice: async (runtime) => calls.media.push({ kind: "voice_start", sessionId: runtime.sessionId }),
      stopVoice: async (runtime, requestId) =>
        calls.media.push({ kind: "voice_stop", sessionId: runtime.sessionId, requestId }),
      cancelVoice: async (runtime) => calls.media.push({ kind: "voice_cancel", sessionId: runtime.sessionId }),
      startCamera: async (runtime) => calls.media.push({ kind: "camera_start", sessionId: runtime.sessionId }),
      captureCameraPhoto: async (runtime, requestId) =>
        calls.media.push({ kind: "camera_photo", sessionId: runtime.sessionId, requestId }),
      closeCamera: async (runtime) => calls.media.push({ kind: "camera_close", sessionId: runtime.sessionId }),
    },
    ensureInitialized: async () => {},
    buildSystemPrompt: () => "",
    runPrompt: async (_runtime, text, images, contexts, requestId) => {
      calls.runs.push({ text, images, contexts, requestId });
    },
    openContext: async () => {},
    openUrl: async (_runtime, url) => {
      calls.urls.push(url);
    },
    exportHtml: async () => {},
    getSources: async () => [],
    activateSource: async () => {},
    getSpeechStatus: async () => ({
      ready: false,
      modelInstalled: false,
      engineAvailable: false,
      modelDir: "/tmp/model",
      customDir: false,
      language: "auto",
    }),
    transcribeAudio: async (_runtime, requestId, pcmBase64, sampleRate) => {
      calls.transcriptions.push({ requestId, pcmBase64, sampleRate });
    },
    log: (line) => calls.logs.push(line),
  });
  const runtime = {
    sessionId: "s1",
    busy: false,
    webviewReady: false,
    pendingContexts: [],
    session: {
      getContextStats: () => ({
        estimatedTokens: 0,
        inputBudgetTokens: 0,
        contextWindow: 0,
        droppedTurns: 0,
        droppedMessages: 0,
        prunedToolResults: 0,
        omittedImages: 0,
        overBudget: false,
      }),
    },
  };
  return { router, calls, runtime };
}

test("消息路由严格校验审批与提问响应，无效输入不会生效", async () => {
  const { router, calls, runtime } = createRouter();

  await router.handle(runtime, "not-an-object");
  await router.handle(runtime, { type: 1 });
  await router.handle(runtime, { type: "send_prompt", text: 123 });
  assert.equal(calls.runs.length, 0);

  await router.handle(runtime, { type: "approval_response", requestId: "r1", approved: true });
  await router.handle(runtime, { type: "approval_response", requestId: "r1", approved: false });
  assert.deepEqual(calls.approvals, [
    { requestId: "r1", approved: true },
    { requestId: "r1", approved: false },
  ]);

  // 非布尔 approved、缺少 requestId 一律忽略，不能借此授权
  await router.handle(runtime, { type: "approval_response", requestId: "r2", approved: "true" });
  await router.handle(runtime, { type: "approval_response", requestId: "r2", approved: 1 });
  await router.handle(runtime, { type: "approval_response", approved: true });
  await router.handle(runtime, { type: "approval_response", requestId: "  ", approved: true });
  assert.equal(calls.approvals.length, 2);

  await router.handle(runtime, {
    type: "answer_question",
    requestId: "",
    response: { status: "declined" },
  });
  await router.handle(runtime, {
    type: "answer_question",
    requestId: "q1",
    response: { status: "answered", answers: [{ id: "q1", selected: ["A"] }] },
  });
  assert.equal(calls.questions.length, 1);
  assert.equal(calls.questions[0].response.status, "answered");

  await router.handle(runtime, { type: "normalize_image_response", requestId: 42 });
  await router.handle(runtime, { type: "normalize_image_response", requestId: "img1" });
  assert.equal(calls.images.length, 1);
  assert.equal(calls.images[0].requestId, "img1");

  await router.handle(runtime, { type: "open_url", url: "javascript:alert(1)" });

  // 语音转写消息做严格校验：缺少字段或类型错误时忽略，有效请求转发给语音服务
  await router.handle(runtime, { type: "transcribe_audio", requestId: "v1", pcmBase64: "", sampleRate: 16000 });
  await router.handle(runtime, { type: "transcribe_audio", requestId: "", pcmBase64: "AAA=", sampleRate: 16000 });
  await router.handle(runtime, { type: "transcribe_audio", requestId: "v2", pcmBase64: "AAA=", sampleRate: "16k" });
  assert.equal(calls.transcriptions.length, 0);
  await router.handle(runtime, { type: "transcribe_audio", requestId: "v3", pcmBase64: "AAA=", sampleRate: 16000 });
  assert.deepEqual(calls.transcriptions, [{ requestId: "v3", pcmBase64: "AAA=", sampleRate: 16000 }]);
  await router.handle(runtime, {
    type: "send_prompt",
    requestId: " p-9 ",
    text: "你好",
    images: "bad",
    contexts: [null],
  });
  assert.equal(calls.urls.length, 0);
  assert.equal(calls.runs.length, 1);
  assert.equal(calls.runs[0].text, "你好");
  assert.equal(calls.runs[0].requestId, "p-9", "提交标识去除首尾空白后透传给运行层");
  assert.deepEqual(calls.runs[0].images, []);
  assert.deepEqual(calls.runs[0].contexts, []);
  assert.ok(calls.logs.length >= 6);
});

test("权限挡位消息：只接受合法枚举并回发确认，无效值保持原挡位", async () => {
  const { router, runtime, calls } = createRouter();
  runtime.permissionMode = "conservative";
  runtime.pendingContexts = [];

  await router.handle(runtime, { type: "set_permission_mode", mode: "yolo" });
  await router.handle(runtime, { type: "set_permission_mode", mode: 1 });
  assert.equal(runtime.permissionMode, "conservative");
  assert.equal(calls.posted.length, 0);

  await router.handle(runtime, { type: "set_permission_mode", mode: "ai" });
  assert.equal(runtime.permissionMode, "ai");
  assert.deepEqual(calls.posted.at(-1), { type: "permission_mode", mode: "ai" });
  assert.ok(calls.logs.some((line) => line.includes("mode switched to ai")));

  await router.handle(runtime, { type: "init" });
  const initMessage = calls.posted.find((message) => message.type === "init");
  assert.equal(initMessage.permissionMode, "ai");
  assert.equal(initMessage.mediaCapture, "extension");
});

test("媒体采集消息：校验 requestId 后转发给媒体控制器", async () => {
  const { router, runtime, calls } = createRouter();

  await router.handle(runtime, { type: "voice_capture_start" });
  await router.handle(runtime, { type: "voice_capture_stop", requestId: "  " });
  await router.handle(runtime, { type: "voice_capture_stop", requestId: "v1" });
  await router.handle(runtime, { type: "voice_capture_cancel" });
  await router.handle(runtime, { type: "camera_capture_start" });
  await router.handle(runtime, { type: "camera_capture_photo", requestId: 12 });
  await router.handle(runtime, { type: "camera_capture_photo", requestId: "p1" });
  await router.handle(runtime, { type: "camera_capture_close" });

  assert.deepEqual(calls.media, [
    { kind: "voice_start", sessionId: "s1" },
    { kind: "voice_stop", sessionId: "s1", requestId: "v1" },
    { kind: "voice_cancel", sessionId: "s1" },
    { kind: "camera_start", sessionId: "s1" },
    { kind: "camera_photo", sessionId: "s1", requestId: "p1" },
    { kind: "camera_close", sessionId: "s1" },
  ]);
  assert.ok(calls.logs.some((line) => line.includes("voice_capture_stop")));
  assert.ok(calls.logs.some((line) => line.includes("camera_capture_photo")));
});
