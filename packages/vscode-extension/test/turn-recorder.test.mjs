import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnRecorder } from "../src/session/run/turn-recorder.ts";

function createRecorder(overrides = {}) {
  const posts = [];
  const persisted = [];
  const recorder = new TurnRecorder({
    runtime: { sessionId: "s1" },
    sessionId: "s1",
    startedAt: 1000,
    output: { appendLine() {} },
    sessionStore: {
      async appendStep(_id, record) {
        persisted.push(record);
        if (overrides.onStep) {
          await overrides.onStep(record);
        }
      },
      async appendTurnEnd(_id, record) {
        persisted.push(record);
      },
    },
    viewHost: {
      postToRuntime(_runtime, message) {
        posts.push(message);
      },
    },
  });
  return { recorder, posts, persisted };
}

test("TurnRecorder 终止事件延后到落盘完成并由运行层释放后才转发", async () => {
  let releaseStep;
  const stepGate = new Promise((resolve) => {
    releaseStep = resolve;
  });
  const { recorder, posts, persisted } = createRecorder({
    onStep: () => stepGate,
  });

  recorder.begin("t1", "test-model");
  recorder.handleEvent({ type: "assistant_start", step: 0 });
  recorder.handleEvent({ type: "text_delta", delta: "完成" });
  recorder.handleEvent({ type: "done", finishReason: "completed" });

  const isDone = (message) =>
    message.type === "agent_event" && message.event.type === "done";
  assert.equal(posts.some(isDone), false, "终止事件不应立即下发");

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
  assert.equal(posts.some(isDone), false, "flush 本身不释放终止事件");

  recorder.releaseTerminal();
  const donePosts = posts.filter(isDone);
  assert.equal(donePosts.length, 1);
  assert.equal(donePosts[0].event.finishReason, "completed");

  recorder.releaseTerminal();
  assert.equal(posts.filter(isDone).length, 1, "终止事件只应释放一次");
});

test("TurnRecorder.fail 的错误终止事件同样延后转发", () => {
  const { recorder, posts } = createRecorder();
  recorder.begin("t1", "test-model");
  recorder.fail("boom");
  const isError = (message) =>
    message.type === "agent_event" && message.event.type === "error";
  assert.equal(posts.some(isError), false);
  recorder.releaseTerminal();
  const errors = posts.filter(isError);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].event.message, "boom");
});
