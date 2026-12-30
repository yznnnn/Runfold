import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Session, UserInput, buildModelHistory, buildUserPromptWithContext } from "@runfold/core";
import { SessionStore } from "@runfold/storage";
import { TurnRecorder } from "../src/session/run/turn-recorder.ts";

/** 合法 PNG 文件头的最小图片数据（仅用于附件读写往返，不参与解码） */
const PNG_A =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_B =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function customTool(name, { execute } = {}) {
  return {
    spec: { name, description: name, parameters: { type: "object", properties: {} } },
    execute: execute ?? (async () => ({ ok: true, content: `ran ${name}` })),
  };
}

function createHost(overrides = {}) {
  return {
    workspaceRoot: "/workspace",
    async readFile() {
      return { content: "", totalLines: 0, truncated: false };
    },
    async writeFile(filePath, content) {
      return { path: filePath, bytes: content.length, created: true };
    },
    async editFile(filePath) {
      return { path: filePath, replaced: 1 };
    },
    async runCommand() {
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
    async searchFiles() {
      return { files: [], matches: [], truncated: false };
    },
    async authorize() {
      return { decision: "allow", source: "readonly" };
    },
    async approve() {
      return true;
    },
    async askUser() {
      return { status: "declined" };
    },
    log() {},
    ...overrides,
  };
}

/** 按脚本依次返回响应的假模型：与真实适配器一致，正文与推理都通过流式回调上报 */
function scriptedModel(responses) {
  const model = {
    calls: 0,
    async complete(messages, tools, options) {
      const next = responses[model.calls];
      model.calls += 1;
      if (!next) {
        throw new Error("测试脚本已耗尽");
      }
      if (typeof next === "function") {
        return next(messages, tools, options);
      }
      const text = next.text ?? "";
      if (text && options.onTextDelta) {
        options.onTextDelta(text);
      }
      if (next.reasoning && options.onReasoningDelta) {
        options.onReasoningDelta(next.reasoning);
      }
      return {
        text,
        ...(next.reasoning ? { reasoning: next.reasoning } : {}),
        ...(next.usage ? { usage: next.usage } : {}),
        toolCalls: next.toolCalls ?? [],
      };
    },
  };
  return model;
}

/**
 * 与 PromptRunner 相同的落盘链路：appendUser → Session.beginTurn().run()（事件交给 TurnRecorder）
 * → flush。只去掉配置、技能与标题生成，聚焦「实时上下文 vs 重放上下文」。
 */
async function createHarness(t, { tools = [], script = [], hostOverrides = {}, systemPrompt = "SYS" } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "runfold-consistency-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspaceRoot = path.join(dataDir, "workspace");
  const sessionStore = new SessionStore(dataDir, "machine1", workspaceRoot, () => {});
  await sessionStore.init();
  const sessionId = sessionStore.createSessionId();

  const toolRegistry = {
    list: () => tools,
    get: (name) => tools.find((tool) => tool.spec.name === name),
  };
  const session = new Session({ id: sessionId, toolRegistry, systemPrompt });
  const model = scriptedModel(script);
  const host = createHost(hostOverrides);
  const events = [];
  const logs = [];
  let turnCounter = 0;

  async function run(text, options = {}) {
    const { images = [], contexts = [], signal } = options;
    turnCounter += 1;
    const turnId = `t${turnCounter}`;
    const startedAt = Date.now();
    const recorder = new TurnRecorder({
      sessionId,
      startedAt,
      sessionStore,
      log: (line) => logs.push(line),
      emitAgentEvent: (event) => events.push(event),
      notify: () => {},
    });
    recorder.begin(turnId, "test-model");
    await sessionStore.appendUser(sessionId, {
      turnId,
      ts: startedAt,
      content: text,
      images,
      contexts,
    });
    await session
      .beginTurn(new UserInput(buildUserPromptWithContext(text, contexts), images))
      .run({
        model,
        permissionGate: host,
        interaction: host,
        toolEnv: host,
        log: (line) => host.log?.(line),
        ...(signal ? { signal } : {}),
        onEvent: (event) => recorder.handleEvent(event),
        onStepClosed: (step) => recorder.recordStep(step),
      });
    await recorder.flush();
    recorder.releaseTerminal();
  }

  async function reload() {
    await sessionStore.flush();
    const loaded = await sessionStore.loadSession(sessionId);
    assert.ok(loaded, "会话应能从日志重新加载");
    return { ...loaded, history: buildModelHistory(loaded.events) };
  }

  /**
   * 核心不变量：实时内存中的模型上下文 ≈ 从会话日志重建的模型上下文。
   *
   * 工具结果若是 JSON 文本，按解析后的结构比较：v2 日志把结构化结果读回为带缩进的 JSON
   * （见 session-log-format 测试），与实时链路的紧凑 JSON 只差空白，内容必须一致。
   */
  async function assertConsistent() {
    const loaded = await reload();
    const live = session.messages.filter((message) => message.role !== "system");
    assert.equal(live.length, loaded.history.length, "实时与重放的消息条数应一致");
    assert.deepEqual(
      normalizeToolResults(loaded.history),
      normalizeToolResults(live),
      "实时模型上下文应与从日志重建的模型上下文一致",
    );
    return loaded;
  }

  return { session, sessionStore, sessionId, model, host, events, logs, run, reload, assertConsistent };
}

function normalizeToolResults(history) {
  return history.map((message) => {
    if (message.role !== "tool") {
      return message;
    }
    try {
      return { ...message, content: { $json: JSON.parse(message.content) } };
    } catch {
      return message;
    }
  });
}

test("一致性：多步工具调用（审批通过 / 拒绝 / 抛错 / 未知工具）的实时上下文与重放一致", async (t) => {
  const writeTool = customTool("write_file", {
    execute: async (args) => ({ ok: true, content: JSON.stringify({ written: args.path }) }),
  });
  const explodeTool = customTool("explode", {
    execute: async () => {
      throw new Error("炸了");
    },
  });
  const deniedTool = customTool("danger");

  const h = await createHarness(t, {
    tools: [writeTool, explodeTool, deniedTool],
    hostOverrides: {
      async authorize(request) {
        if (request.toolName === "danger") {
          return { decision: "deny", source: "rule", reason: "危险命令" };
        }
        if (request.toolName === "write_file") {
          return { decision: "ask", source: "mode" };
        }
        return { decision: "allow", source: "readonly" };
      },
    },
    script: [
      {
        reasoning: "先想清楚",
        text: "先动手",
        toolCalls: [
          { id: "c1", name: "write_file", arguments: { path: "a.txt" } },
          { id: "c2", name: "explode", arguments: {} },
          { id: "c3", name: "danger", arguments: {} },
          { id: "c4", name: "missing_tool", arguments: { x: 1 } },
        ],
      },
      { text: "全部处理完了" },
    ],
  });

  const contexts = [
    { kind: "file", path: "demo.js" },
    { kind: "selection", path: "demo.js", startLine: 4, endLine: 7 },
  ];
  const images = [{ name: "shot.png", dataUrl: PNG_A, width: 1, height: 1 }];
  await h.run("看看 @demo.js:4-7 并写文件", { images, contexts });

  const loaded = await h.assertConsistent();
  assert.deepEqual(
    loaded.history.map((message) => message.role),
    ["user", "assistant", "tool", "tool", "tool", "tool", "assistant"],
  );
  assert.match(loaded.history[0].content, /附加上下文/);
  assert.equal(loaded.history[0].images[0].dataUrl, PNG_A);
  assert.equal(loaded.history[1].reasoning, "先想清楚");
  assert.equal(loaded.history[1].toolCalls.length, 4);
  assert.equal(loaded.history.at(-1).content, "全部处理完了");
});

test("一致性：工具返回图片时的合成 user 消息在重放后保持一致", async (t) => {
  const shotTool = customTool("shot", {
    execute: async () => ({
      ok: true,
      content: "已截图",
      images: [{ name: "shot.png", dataUrl: PNG_B, width: 1, height: 1 }],
    }),
  });
  const h = await createHarness(t, {
    tools: [shotTool],
    script: [
      { toolCalls: [{ id: "c1", name: "shot", arguments: { path: "shot.png" } }] },
      { text: "看到了" },
    ],
  });

  await h.run("截个图");

  const loaded = await h.assertConsistent();
  assert.deepEqual(
    loaded.history.map((message) => message.role),
    ["user", "assistant", "tool", "user", "assistant"],
  );
  const synthetic = loaded.history[3];
  assert.equal(synthetic.synthetic, "tool_image");
  assert.match(synthetic.content, /shot（shot\.png）：1 张/);
  assert.equal(synthetic.images[0].dataUrl, PNG_B);
  // 纯文本工具结果不经过 JSON 归一化，逐字节一致
  assert.equal(loaded.history[2].content, "已截图");
});

test("一致性：审批阶段中止时两侧都不保留未配对的工具调用", async (t) => {
  const controller = new AbortController();
  const writeTool = customTool("write_file");
  const h = await createHarness(t, {
    tools: [writeTool],
    hostOverrides: {
      async authorize() {
        return { decision: "ask", source: "mode" };
      },
      async approve() {
        controller.abort();
        return true;
      },
    },
    script: [
      { text: "准备写入", toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "a.txt" } }] },
      { text: "不会调用" },
    ],
  });

  await h.run("写个文件", { signal: controller.signal });

  const loaded = await h.assertConsistent();
  assert.deepEqual(loaded.history.map((message) => message.role), ["user"]);
  assert.equal(h.events.at(-1).type, "aborted");
  const step = loaded.events.find((event) => event.type === "step");
  assert.equal(step.interrupted, true, "中断步骤应保留在日志中但不进入模型上下文");
});

test("一致性：工具执行后中止时整步回滚，重放同样跳过该步骤", async (t) => {
  const controller = new AbortController();
  const ping = customTool("ping", {
    execute: async () => {
      controller.abort();
      return { ok: true, content: "pong" };
    },
  });
  const h = await createHarness(t, {
    tools: [ping],
    script: [{ toolCalls: [{ id: "c1", name: "ping", arguments: {} }] }, { text: "不会调用" }],
  });

  await h.run("跑", { signal: controller.signal });

  const loaded = await h.assertConsistent();
  assert.deepEqual(loaded.history.map((message) => message.role), ["user"]);
  assert.equal(h.events.at(-1).type, "aborted");
});

test("一致性：重复调用熔断后已提交步骤在重放中保持一致", async (t) => {
  const ping = customTool("ping");
  const repeat = { toolCalls: [{ id: "c", name: "ping", arguments: { x: 1 } }] };
  const h = await createHarness(t, {
    tools: [ping],
    script: [repeat, repeat, repeat, { text: "不会执行到这里" }],
  });

  await h.run("循环调用");

  const loaded = await h.assertConsistent();
  assert.deepEqual(
    loaded.history.map((message) => message.role),
    ["user", "assistant", "tool", "assistant", "tool"],
  );
  assert.equal(h.events.at(-1).type, "error");
  assert.equal(loaded.events.filter((event) => event.type === "step" && event.interrupted).length, 1);
});

test("一致性：多回合累计后实时上下文与重放上下文一致", async (t) => {
  const echo = customTool("echo", {
    execute: async (args) => ({ ok: true, content: `回声：${args.text}` }),
  });
  const h = await createHarness(t, {
    tools: [echo],
    script: [
      { text: "第一轮", toolCalls: [{ id: "c1", name: "echo", arguments: { text: "你好" } }] },
      { text: "第一轮完成" },
      { text: "第二轮完成" },
    ],
  });

  await h.run("第一轮提问");
  await h.run("第二轮提问");

  const loaded = await h.assertConsistent();
  assert.deepEqual(
    loaded.history.map((message) => message.role),
    ["user", "assistant", "tool", "assistant", "user", "assistant"],
  );
  assert.equal(loaded.history[3].content, "第一轮完成");
  assert.equal(loaded.history[5].content, "第二轮完成");
});
