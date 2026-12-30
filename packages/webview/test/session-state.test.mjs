import test from "node:test";
import assert from "node:assert/strict";
import { buildUiStateFromEvents } from "../src/state/replay.ts";
import { reducer } from "../src/state/reducer.ts";
import { INITIAL_STATE } from "../src/state/types.ts";

function dispatch(state, ...actions) {
  return actions.reduce((current, action) => reducer(current, action), state);
}

function event(action) {
  return { type: "agent_event", event: action };
}

test("buildUiStateFromEvents 重建用户消息、步骤与工具调用", () => {
  const state = buildUiStateFromEvents([
    {
      type: "user",
      turnId: "t1",
      ts: 100,
      content: "看看 a.ts",
      images: [
        { dataUrl: "data:image/png;base64,AAA", name: "a.png", width: 10, height: 10 },
      ],
      contexts: [{ kind: "selection", path: "a.ts", startLine: 1, endLine: 3 }],
    },
    {
      type: "step",
      turnId: "t1",
      index: 0,
      startedAt: 1000,
      endedAt: 1600,
      reasoning: "先读取文件",
      content: "我来读取",
      toolCalls: [
        {
          id: "c1",
          name: "read_file",
          arguments: { path: "a.ts" },
          status: "done",
          result: "file content",
          startedAt: 1100,
          endedAt: 1500,
        },
      ],
      usage: { promptTokens: 10, completionTokens: 5 },
    },
    {
      type: "step",
      turnId: "t1",
      index: 1,
      startedAt: 2000,
      endedAt: 2300,
      content: "完成",
      usage: { promptTokens: 12, completionTokens: 6 },
    },
    {
      type: "turn_end",
      turnId: "t1",
      ts: 2400,
      finishReason: "completed",
      meta: { timestamp: 100, elapsedMs: 2300, model: "mock" },
    },
  ]);

  assert.equal(state.seq, 2);
  assert.equal(state.messages.length, 2);

  const [user, assistant] = state.messages;
  assert.equal(user.role, "user");
  assert.equal(user.content, "看看 a.ts");
  assert.equal(user.timestamp, 100);
  assert.equal(user.images.length, 1);
  assert.equal(user.contexts[0].path, "a.ts");

  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.id, "a-2");
  assert.equal(assistant.streaming, false);
  assert.deepEqual(assistant.meta, { timestamp: 100, elapsedMs: 2300, model: "mock" });
  assert.equal(assistant.steps.length, 2);

  const [first, second] = assistant.steps;
  assert.equal(first.reasoning, "先读取文件");
  assert.equal(first.content, "我来读取");
  assert.equal(first.toolCalls[0].callId, "c1");
  assert.equal(first.toolCalls[0].status, "done");
  assert.equal(first.toolCalls[0].argsText, JSON.stringify({ path: "a.ts" }, null, 2));
  assert.equal(first.toolCalls[0].result, "file content");
  // 含工具调用的步骤不推算 generationMs
  assert.equal(first.generationMs, undefined);
  // 无工具调用且带 usage 的步骤用起止时间补齐 generationMs
  assert.equal(second.generationMs, 300);
});

test("buildUiStateFromEvents 处理中止与错误 turn", () => {
  const aborted = buildUiStateFromEvents([
    { type: "turn_end", turnId: "t1", ts: 50, finishReason: "aborted" },
  ]);
  assert.equal(aborted.messages.length, 1);
  assert.equal(aborted.messages[0].steps.length, 1);
  assert.equal(aborted.messages[0].steps[0].content, "（已停止）");
  assert.equal(aborted.messages[0].steps[0].startedAt, 50);

  const errored = buildUiStateFromEvents([
    { type: "turn_end", turnId: "t2", ts: 60, finishReason: "error", error: "boom" },
  ]);
  assert.equal(errored.messages.length, 1);
  assert.equal(errored.messages[0].error, "boom");
  assert.equal(errored.messages[0].steps.length, 0);

  // 正常结束但没有步骤记录的 turn 不生成空助手消息
  const empty = buildUiStateFromEvents([
    { type: "turn_end", turnId: "t3", ts: 70, finishReason: "completed" },
  ]);
  assert.equal(empty.messages.length, 0);
});

test("reducer 收到 prompt_rejected 时撤销乐观消息并在无活跃输出时解除忙碌", () => {
  const submitted = dispatch(INITIAL_STATE, {
    type: "local_submit",
    requestId: "p-1",
    text: "被拒绝的消息",
    timestamp: 10,
  });
  assert.equal(submitted.busy, true);
  assert.equal(submitted.messages[0].requestId, "p-1");

  const rejected = dispatch(submitted, { type: "prompt_rejected", requestId: "p-1" });
  assert.equal(rejected.messages.length, 0, "被拒绝提交的乐观用户消息应被移除");
  assert.equal(rejected.busy, false, "没有活跃输出时应解除忙碌，输入区可重新提交");

  // 连续两次提交时只有被拒绝的那条被移除；仍有待回应的提交时保持忙碌
  const twoSubmitted = dispatch(submitted, {
    type: "local_submit",
    requestId: "p-2",
    text: "第二条",
    timestamp: 11,
  });
  const stillBusy = dispatch(twoSubmitted, { type: "prompt_rejected", requestId: "p-2" });
  assert.deepEqual(
    stillBusy.messages.map((message) => message.content),
    ["被拒绝的消息"],
  );
  assert.equal(stillBusy.busy, true, "还有已接受的提交在运行时不得提前解锁输入区");

  // 已有活跃助手输出时拒绝并发提交：消息被移除但保持忙碌，不提前解锁输入区
  const streaming = dispatch(
    INITIAL_STATE,
    { type: "local_submit", requestId: "p-3", text: "第一轮", timestamp: 12 },
    event({ type: "assistant_start", step: 0 }),
    { type: "local_submit", requestId: "p-4", text: "并发提交", timestamp: 13 },
    { type: "prompt_rejected", requestId: "p-4" },
  );
  assert.deepEqual(
    streaming.messages.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(streaming.busy, true);
});

test("reducer 处理本地提交、重置与会话装载", () => {
  const submitted = dispatch(INITIAL_STATE, {
    type: "local_submit",
    text: "你好",
    images: [{ dataUrl: "data:image/png;base64,AAA", width: 4, height: 4 }],
    contexts: [{ kind: "file", path: "a.ts" }],
    timestamp: 123,
  });
  assert.equal(submitted.busy, true);
  assert.equal(submitted.activeAssistantId, null);
  assert.equal(submitted.messages.length, 1);
  assert.equal(submitted.messages[0].id, "u-1");
  assert.equal(submitted.messages[0].content, "你好");
  assert.equal(submitted.messages[0].timestamp, 123);

  const reset = dispatch(submitted, { type: "local_reset" });
  assert.equal(reset.messages.length, 0);
  assert.equal(reset.seq, submitted.seq + 1);
  assert.equal(reset.busy, false);

  // load_session 重建消息但保留运行状态
  const loaded = dispatch(
    reset,
    { type: "sync_busy", busy: true },
    {
      type: "load_session",
      events: [
        { type: "user", turnId: "t1", ts: 1, content: "历史问题" },
        {
          type: "step",
          turnId: "t1",
          index: 0,
          startedAt: 2,
          endedAt: 4,
          content: "历史回答",
        },
        { type: "turn_end", turnId: "t1", ts: 5, finishReason: "completed" },
      ],
    },
  );
  assert.equal(loaded.busy, true);
  assert.equal(loaded.messages.length, 2);
  assert.equal(loaded.messages[1].content, undefined);
  assert.equal(loaded.messages[1].steps[0].content, "历史回答");
});

test("reducer 管理审批请求去重与解决", () => {
  const request = {
    id: "req-1",
    toolName: "run_command",
    summary: "执行命令",
    arguments: { command: "ls" },
  };
  const requested = dispatch(
    INITIAL_STATE,
    { type: "approval_request", request },
    { type: "approval_request", request: { ...request, summary: "重复请求" } },
  );
  assert.equal(requested.busy, true);
  assert.equal(requested.pendingApprovals.length, 1);
  assert.equal(requested.pendingApprovals[0].summary, "重复请求");

  const resolved = dispatch(requested, {
    type: "approval_resolved",
    requestId: "req-1",
    approved: true,
  });
  assert.equal(resolved.pendingApprovals.length, 0);
});

test("reducer 顺序应用流式事件并收尾", () => {
  let state = dispatch(
    INITIAL_STATE,
    event({ type: "assistant_start", step: 0 }),
    event({ type: "text_delta", delta: "你" }),
    event({ type: "text_delta", delta: "好" }),
    event({ type: "step_usage", usage: { promptTokens: 8, completionTokens: 3 } }),
  );

  assert.equal(state.messages.length, 1);
  const assistantId = state.activeAssistantId;
  assert.equal(assistantId, "a-1");
  assert.equal(state.messages[0].streaming, true);
  assert.equal(state.messages[0].steps[0].content, "你好");
  assert.equal(state.messages[0].steps[0].usage.promptTokens, 8);
  assert.equal(typeof state.messages[0].steps[0].generationMs, "number");

  state = dispatch(
    state,
    event({ type: "tool_start", call: { id: "c1", name: "read_file", arguments: { path: "a.ts" } } }),
  );
  assert.equal(state.messages[0].steps[0].toolCalls.length, 1);
  assert.equal(state.messages[0].steps[0].toolCalls[0].status, "running");
  assert.equal(
    state.messages[0].steps[0].toolCalls[0].argsText,
    JSON.stringify({ path: "a.ts" }, null, 2),
  );

  state = dispatch(
    state,
    event({
      type: "tool_result",
      callId: "c1",
      name: "read_file",
      ok: true,
      content: "ok",
      arguments: { path: "a.ts" },
    }),
  );
  const tool = state.messages[0].steps[0].toolCalls[0];
  assert.equal(tool.status, "done");
  assert.equal(tool.result, "ok");
  assert.equal(typeof tool.endedAt, "number");

  const meta = { timestamp: 1, elapsedMs: 20, model: "mock" };
  state = dispatch(state, event({ type: "done", finishReason: "completed", meta }));
  assert.equal(state.busy, false);
  assert.equal(state.activeAssistantId, null);
  assert.equal(state.messages[0].streaming, false);
  assert.deepEqual(state.messages[0].meta, meta);
  assert.equal(typeof state.messages[0].steps[0].endedAt, "number");
});

test("reducer 在同一 turn 内追加新步骤并在无活跃助手时记录错误", () => {
  const twoSteps = dispatch(
    INITIAL_STATE,
    event({ type: "assistant_start", step: 0 }),
    event({ type: "text_delta", delta: "第一步" }),
    event({ type: "assistant_start", step: 1 }),
    event({ type: "reasoning_delta", delta: "再想想" }),
  );
  assert.equal(twoSteps.messages.length, 1);
  assert.equal(twoSteps.messages[0].steps.length, 2);
  assert.equal(twoSteps.messages[0].steps[0].content, "第一步");
  assert.equal(twoSteps.messages[0].steps[0].endedAt !== undefined, true);
  assert.equal(twoSteps.messages[0].steps[1].reasoning, "再想想");

  const errored = dispatch(
    INITIAL_STATE,
    event({ type: "error", message: "网络错误", meta: { timestamp: 2, elapsedMs: 5, model: "mock" } }),
  );
  assert.equal(errored.busy, false);
  assert.equal(errored.messages.length, 1);
  assert.equal(errored.messages[0].error, "网络错误");
  assert.equal(errored.messages[0].steps.length, 0);

  const aborted = dispatch(
    INITIAL_STATE,
    event({ type: "assistant_start", step: 0 }),
    event({ type: "aborted" }),
  );
  assert.equal(aborted.busy, false);
  assert.equal(aborted.messages[0].steps[0].content, "（已停止）");
});
