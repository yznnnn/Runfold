import { test } from "node:test";
import assert from "node:assert/strict";
import { Step } from "@runfold/agent-core";
import { TurnRecorder } from "../src/session/run/turn-recorder.ts";

function createRecorder(overrides = {}) {
  const events = [];
  const notices = [];
  const logs = [];
  const persisted = [];
  const recorder = new TurnRecorder({
    sessionId: "s1",
    startedAt: 1000,
    sessionStore: {
      async appendStep(_id, record) {
        persisted.push(record);
        if (overrides.onStep) {
          await overrides.onStep(record);
        }
      },
      async appendTurnEnd(_id, record) {
        persisted.push(record);
        if (overrides.onTurnEnd) {
          await overrides.onTurnEnd(record);
        }
      },
    },
    log: (line) => logs.push(line),
    emitAgentEvent: (event) => events.push(event),
    notify: (level, message) => notices.push({ level, message }),
  });
  return { recorder, events, notices, logs, persisted };
}

test("TurnRecorder 终止事件延后到落盘完成并由运行层释放后才转发", async () => {
  let releaseStep;
  const stepGate = new Promise((resolve) => {
    releaseStep = resolve;
  });
  const { recorder, events, persisted } = createRecorder({
    onStep: () => stepGate,
  });

  recorder.begin("t1", "test-model");
  const step = new Step(0, 0);
  step.appendText("完成");
  step.close(false);
  recorder.recordStep(step);
  recorder.handleEvent({ type: "assistant_start", step: 0 });
  recorder.handleEvent({ type: "text_delta", delta: "完成" });
  recorder.handleEvent({ type: "done", finishReason: "completed" });

  const isDone = (event) => event.type === "done";
  assert.equal(events.some(isDone), false, "终止事件不应立即下发");

  let flushed = false;
  const flushing = recorder.flush().then(() => {
    flushed = true;
  });
  await Promise.resolve();
  assert.equal(flushed, false, "flush 应等待未完成的落盘任务");
  releaseStep();
  await flushing;
  assert.equal(flushed, true);
  assert.equal(persisted[0].type, "step");
  assert.equal(persisted[1].type, "turn_end");
  assert.equal(events.some(isDone), false, "flush 本身不释放终止事件");

  recorder.releaseTerminal();
  const doneEvents = events.filter(isDone);
  assert.equal(doneEvents.length, 1);
  assert.equal(doneEvents[0].finishReason, "completed");

  recorder.releaseTerminal();
  assert.equal(events.filter(isDone).length, 1, "终止事件只应释放一次");
});

test("TurnRecorder.fail 的错误终止事件同样延后转发", () => {
  const { recorder, events } = createRecorder();
  recorder.begin("t1", "test-model");
  recorder.fail("boom");
  const isError = (event) => event.type === "error";
  assert.equal(events.some(isError), false);
  recorder.releaseTerminal();
  const errors = events.filter(isError);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "boom");
});

test("TurnRecorder 落盘 Step 快照的完整内容，同时仅截断转发给界面的事件", async () => {
  const longResult = "x".repeat(13000);
  const { recorder, events, persisted } = createRecorder();

  recorder.begin("t1", "test-model");
  const call = { id: "c1", name: "read_file", arguments: { path: "a.ts" } };
  const step = new Step(1, 0, 5);
  step.appendReasoning("先分析");
  step.appendText("再调用工具");
  step.markToolStarted(call, 10);
  step.complete({ text: "", toolCalls: [call] });
  step.recordToolResult(call, { ok: true, content: longResult }, 20);
  step.close(false, 30);

  recorder.handleEvent({ type: "assistant_start", step: 1 });
  recorder.handleEvent({ type: "reasoning_delta", delta: "先分析" });
  recorder.handleEvent({ type: "text_delta", delta: "再调用工具" });
  recorder.handleEvent({ type: "tool_start", call });
  recorder.handleEvent({
    type: "tool_result",
    callId: "c1",
    name: "read_file",
    ok: true,
    content: longResult,
  });
  recorder.recordStep(step);
  recorder.handleEvent({ type: "done", finishReason: "completed" });
  await recorder.flush();
  recorder.releaseTerminal();

  assert.equal(persisted.length, 2);
  const [stepRecord, turnEnd] = persisted;
  assert.equal(stepRecord.type, "step");
  assert.equal(stepRecord.turnId, "t1");
  assert.equal(stepRecord.index, 1);
  assert.equal(stepRecord.reasoning, "先分析");
  assert.equal(stepRecord.content, "再调用工具");
  assert.equal(stepRecord.startedAt, 5);
  assert.equal(stepRecord.endedAt, 30);
  assert.equal(stepRecord.toolCalls[0].result, longResult);
  assert.equal(stepRecord.toolCalls[0].status, "done");
  assert.equal(stepRecord.toolCalls[0].startedAt, 10);
  assert.equal(stepRecord.toolCalls[0].endedAt, 20);
  assert.equal(turnEnd.type, "turn_end");
  assert.equal(turnEnd.finishReason, "completed");

  const emittedToolResult = events.find((event) => event.type === "tool_result");
  assert.equal(emittedToolResult.content, `${longResult.slice(0, 12000)}\n…(结果已截断)`);
  assert.equal(stepRecord.toolCalls[0].result, longResult, "截断不得影响已落盘的完整工具结果");
});

test("TurnRecorder 跳过空 Step，中断 Step 的未完成工具调用以已中止占位", async () => {
  const { recorder, persisted } = createRecorder();
  recorder.begin("t1", "test-model");

  const empty = new Step(0, 0, 1);
  empty.close(false, 2);
  recorder.recordStep(empty);
  assert.equal(persisted.length, 0, "空 step 不落盘");

  const call = { id: "c1", name: "write_file", arguments: { path: "a.txt" } };
  const interrupted = new Step(1, 0, 3);
  interrupted.appendText("准备写入");
  interrupted.markToolStarted(call, 4);
  interrupted.close(true, 5);
  recorder.recordStep(interrupted);
  await recorder.flush();

  assert.equal(persisted.length, 1);
  const record = persisted[0];
  assert.equal(record.interrupted, true);
  assert.equal(record.toolCalls[0].status, "error");
  assert.equal(record.toolCalls[0].result, JSON.stringify({ error: "已中止" }));
  assert.equal(record.toolCalls[0].startedAt, 4);
  assert.equal(record.toolCalls[0].endedAt, 5);
});

test("TurnRecorder 落盘失败时记录日志且只通知一次，flush 不抛错", async () => {
  const { recorder, notices, logs } = createRecorder({
    onStep: () => {
      throw new Error("disk full");
    },
    onTurnEnd: () => {
      throw new Error("disk full");
    },
  });

  recorder.begin("t1", "test-model");
  const step = new Step(0, 0);
  step.appendText("内容");
  step.close(false);
  recorder.recordStep(step);
  recorder.handleEvent({ type: "done", finishReason: "completed" });
  await recorder.flush();

  assert.equal(logs.length, 2);
  assert.equal(logs[0], "[storage] 写入会话失败：disk full");
  assert.deepEqual(notices, [
    {
      level: "error",
      message: "持久化写入失败：disk full。本次对话仍可继续，但重启后可能丢失记录。",
    },
  ]);
});
