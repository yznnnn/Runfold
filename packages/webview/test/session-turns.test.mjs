import test from "node:test";
import assert from "node:assert/strict";
import { deriveSessionTurns, summarizeTurnPrompt } from "../src/session/turns.ts";

function user(id, content, extra = {}) {
  return { id, role: "user", content, ...extra };
}

function assistant(id, steps, extra = {}) {
  return { id, role: "assistant", steps, streaming: false, ...extra };
}

function step(toolCalls = []) {
  return { reasoning: "", content: "", toolCalls };
}

function tool(callId) {
  return { callId, name: "read_file", argsText: "{}", status: "done" };
}

test("deriveSessionTurns 按用户消息切分轮次并归并助手进度", () => {
  const turns = deriveSessionTurns([
    user("u-1", "检查项目结构", { timestamp: 100 }),
    assistant("a-1", [step([tool("c1"), tool("c2")]), step(), step([tool("c3")])], {
      meta: { timestamp: 100, elapsedMs: 1200, model: "mock" },
    }),
    user("u-2", "整理验证结果", { timestamp: 200 }),
    assistant("a-2", [step()], { streaming: true }),
  ]);

  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], {
    id: "u-1",
    prompt: "检查项目结构",
    timestamp: 100,
    status: "done",
    stepCount: 3,
    toolCallCount: 3,
  });
  assert.equal(turns[1].status, "streaming");
  assert.equal(turns[1].stepCount, 1);
  assert.equal(turns[1].toolCallCount, 0);
});

test("deriveSessionTurns 标记出错轮次，并忽略首个用户消息之前的助手消息", () => {
  const turns = deriveSessionTurns([
    assistant("a-0", [step([tool("c0")])]),
    user("u-1", "执行构建"),
    assistant("a-1", [step()], { error: "模型请求失败" }),
    user("u-2", "重试一次"),
    assistant("a-2", [step()]),
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0].id, "u-1");
  assert.equal(turns[0].status, "error");
  assert.equal(turns[0].stepCount, 1);
  assert.equal(turns[1].status, "done");
});

test("deriveSessionTurns 在 busy 且助手尚未出现时把末轮视为进行中", () => {
  const turns = deriveSessionTurns([user("u-1", "第一轮"), user("u-2", "第二轮")], {
    busy: true,
  });
  assert.equal(turns[0].status, "done");
  assert.equal(turns[1].status, "streaming");

  const idle = deriveSessionTurns([user("u-1", "第一轮")], { busy: false });
  assert.equal(idle[0].status, "done");
});

test("summarizeTurnPrompt 提取首行正文并处理上下文与图片回退", () => {
  assert.equal(
    summarizeTurnPrompt(
      user("u-1", "\n  \n  看看  @src/a.ts  的用法\n第二行", {
        contexts: [{ kind: "file", path: "src/a.ts" }],
      }),
    ),
    "看看 的用法",
  );
  assert.equal(
    summarizeTurnPrompt(
      user("u-2", "@src/a.ts", { contexts: [{ kind: "file", path: "src/a.ts" }] }),
    ),
    "src/a.ts",
  );
  assert.equal(
    summarizeTurnPrompt(
      user("u-3", "", {
        images: [{ dataUrl: "data:image/png;base64,AAA", name: "a.png" }],
      }),
    ),
    "图片消息",
  );
  assert.equal(summarizeTurnPrompt(user("u-4", "   ")), "新一轮对话");
});
