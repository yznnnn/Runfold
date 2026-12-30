import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Session, buildModelHistory } from "@runfold/core";
import { SessionStore } from "@runfold/storage";
import { PromptRunner } from "../src/session/run/prompt-runner.ts";
import { CapabilityToolkit } from "../src/tools/registry.ts";

const BASE_CONFIG = {
  provider: "mock",
  baseUrl: "https://example.invalid/v1",
  model: "test-model",
  searchProvider: "off",
  supportsVision: true,
  contextWindow: 128000,
};

function createTool(hostWrites) {
  return {
    spec: {
      name: "save_note",
      description: "保存一条笔记",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
    permission: { risk: "write", kind: "write" },
    async execute(args, ctx) {
      const result = await ctx.env.writeFile("note.txt", String(args.text ?? ""));
      hostWrites.push(result);
      return { ok: true, content: `已写入 ${result.path}` };
    },
  };
}

async function createHarness(t, options = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "runfold-prompt-runner-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspaceRoot = path.join(dataDir, "workspace");
  const sessionStore = new SessionStore(dataDir, "machine1", workspaceRoot, () => {});
  await sessionStore.init();
  const sessionId = sessionStore.createSessionId();

  const tool = createTool(options.hostWrites ?? []);
  const capability = { id: "test", tools: [tool] };
  const toolkit = new CapabilityToolkit();
  const session = new Session({ toolRegistry: toolkit, systemPrompt: "initial" });
  const runtime = {
    sessionId,
    session,
    toolkit,
    turnCounter: 0,
    busy: false,
    runSeq: 0,
    webviewReady: true,
    pendingContexts: [],
    permissionMode: "conservative",
    latestUserRequest: "",
  };

  const events = [];
  const notices = [];
  const rejections = [];
  const contextUsages = [];
  const logs = [];
  const approvals = [];
  const hostContexts = [];
  const stats = { sessionChanges: 0, releases: 0, refreshes: 0, ensureCalls: 0 };
  let modelCalls = 0;

  const config = { ...BASE_CONFIG, ...(options.config ?? {}) };
  const model = {
    async complete(messages, _tools, requestOptions) {
      const callIndex = modelCalls++;
      if (options.onModelCall) {
        const handled = await options.onModelCall(callIndex, messages, requestOptions, runtime);
        if (handled) {
          return handled;
        }
      }
      if (callIndex === 0) {
        requestOptions.onTextDelta?.("准备写入笔记");
        return {
          text: "准备写入笔记",
          toolCalls: [{ id: "call-1", name: "save_note", arguments: { text: "第一版" } }],
        };
      }
      const toolMessage = messages.find((message) => message.role === "tool");
      const text = `写入完成：${toolMessage?.content ?? "无结果"}`;
      requestOptions.onTextDelta?.(text);
      return {
        text,
        toolCalls: [],
      };
    },
  };

  const host = {
    workspaceRoot,
    async readFile() {
      return { content: "", totalLines: 0, truncated: false };
    },
    async writeFile(filePath, content) {
      return { path: filePath, bytes: Buffer.byteLength(content), created: true };
    },
    async editFile() {
      return { path: "note.txt", replaced: 0 };
    },
    async runCommand() {
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
    async searchFiles() {
      return { files: [], matches: [], truncated: false };
    },
    async authorize(request) {
      approvals.push(request);
      return { decision: "ask", source: "mode", reason: "需要确认" };
    },
    async approve(request) {
      if (options.onApprove) {
        return options.onApprove(request, runtime);
      }
      return true;
    },
    async askUser() {
      throw new Error("本测试不应调用 askUser");
    },
  };

  const runner = new PromptRunner({
    ensureInitialized: async () => {
      stats.ensureCalls += 1;
    },
    configStore: {
      async load() {
        return { config, apiKey: "test-key" };
      },
    },
    sessionStore,
    skillManager: options.skillManager ?? {
      getPromptSkills: () => [],
      async loadForAgent() {
        return "";
      },
    },
    log: (line) => logs.push(line),
    emitAgentEvent: (_runtime, event) => events.push({ event, busy: runtime.busy }),
    notify: (_runtime, level, message) => notices.push({ level, message }),
    rejectPrompt: (_runtime, rejection) => rejections.push(rejection),
    emitContextUsage: (_runtime, usage) => contextUsages.push(usage),
    onSessionsChanged: () => {
      stats.sessionChanges += 1;
    },
    onRunReleased: () => {
      stats.releases += 1;
    },
    createHost: (context) => {
      hostContexts.push(context);
      return host;
    },
    buildCapabilities: () => [capability],
    buildSystemPromptFromCapabilities: () => "test system prompt",
    refreshQuota: async () => {
      stats.refreshes += 1;
    },
    createModelClient: () => model,
  });

  return {
    runner,
    runtime,
    sessionStore,
    events,
    notices,
    rejections,
    contextUsages,
    logs,
    approvals,
    hostContexts,
    stats,
    getModelCalls: () => modelCalls,
  };
}

test("PromptRunner 在纯 Node 下跑通模型、审批、工具、落盘与恢复历史", async (t) => {
  const h = await createHarness(t);
  await h.runner.run(h.runtime, "帮我保存笔记");

  assert.equal(h.runtime.busy, false);
  assert.equal(h.runtime.activeRunPromise, undefined);
  assert.equal(h.runtime.abortController, undefined);
  assert.equal(h.runtime.turnCounter, 1);
  assert.equal(h.runtime.latestUserRequest, "帮我保存笔记");
  assert.equal(h.getModelCalls(), 2);
  assert.equal(h.approvals.length, 1);
  assert.equal(h.approvals[0].toolName, "save_note");
  assert.equal(h.stats.ensureCalls, 1);
  assert.equal(h.stats.releases, 1);
  assert.equal(h.stats.refreshes, 1);
  assert.equal(h.stats.sessionChanges, 2);
  assert.ok(h.contextUsages.length >= 2);
  assert.equal(h.hostContexts[0].apiKey, "test-key");

  const doneEntries = h.events.filter(({ event }) => event.type === "done");
  assert.equal(doneEntries.length, 1);
  assert.equal(doneEntries[0].busy, false, "done 下发时运行忙碌状态必须已解除");
  assert.ok(h.events.some(({ event }) => event.type === "tool_result" && event.ok));

  const loaded = await h.sessionStore.loadSession(h.runtime.sessionId);
  assert.ok(loaded);
  assert.deepEqual(
    loaded.events.map((event) => event.type),
    ["user", "step", "step", "turn_end"],
  );
  const history = buildModelHistory(loaded.events);
  assert.deepEqual(
    history.map((message) => message.role),
    ["user", "assistant", "tool", "assistant"],
  );
  assert.equal(history[2].content, "已写入 note.txt");
  assert.equal(history.at(-1).content, "写入完成：已写入 note.txt");
});

test("PromptRunner 在审批阶段中止时不执行工具，且中断步骤不进入恢复历史", async (t) => {
  const h = await createHarness(t, {
    onApprove: (_request, runtime) => {
      runtime.abortController.abort();
      return true;
    },
  });
  await h.runner.run(h.runtime, "先别急着写");

  assert.equal(h.runtime.busy, false);
  assert.equal(h.getModelCalls(), 1, "中止后不应继续下一轮模型请求");
  assert.equal(h.events.some(({ event }) => event.type === "tool_start"), false);
  assert.equal(h.events.at(-1).event.type, "aborted");
  assert.equal(h.events.at(-1).busy, false);
  assert.equal(h.runtime.session.messages.some((message) => message.toolCalls?.length), false);

  const loaded = await h.sessionStore.loadSession(h.runtime.sessionId);
  assert.ok(loaded);
  const persistedStep = loaded.events.find((event) => event.type === "step");
  assert.equal(persistedStep.interrupted, true);
  assert.equal(buildModelHistory(loaded.events).some((message) => message.role === "assistant"), false);
});

test("PromptRunner 忙时拒绝并发提交且不启动新模型请求", async (t) => {
  const h = await createHarness(t);
  h.runtime.busy = true;

  await h.runner.run(h.runtime, "第二条消息");

  assert.equal(h.runtime.busy, true);
  assert.equal(h.runtime.runSeq, 0);
  assert.equal(h.getModelCalls(), 0);
  assert.deepEqual(h.notices, [
    { level: "info", message: "上一条消息仍在处理收尾，请稍候再发送。" },
  ]);
});

test("PromptRunner 忙时对带 requestId 的提交回发拒绝回执并带回原始输入", async (t) => {
  const h = await createHarness(t);
  h.runtime.busy = true;

  const images = [{ dataUrl: "data:image/png;base64,AAA", name: "a.png", width: 1, height: 1 }];
  const contexts = [{ kind: "file", path: "demo.js" }];
  await h.runner.run(h.runtime, "第二条消息", images, contexts, "p-7");

  assert.equal(h.runtime.busy, true);
  assert.equal(h.runtime.runSeq, 0);
  assert.equal(h.getModelCalls(), 0);
  assert.deepEqual(h.rejections, [
    {
      requestId: "p-7",
      reason: "上一条消息仍在处理收尾，请稍候再发送。",
      text: "第二条消息",
      images,
      contexts,
    },
  ]);
  assert.equal(h.notices.length, 0, "有回执时不再重复下发普通通知");
});

test("PromptRunner 手动技能命令在纯运行层展开后传给模型", async (t) => {
  const seenInputs = [];
  const h = await createHarness(t, {
    skillManager: {
      getPromptSkills: () => [{ name: "demo" }],
      async loadForAgent(name) {
        return `技能正文：${name}`;
      },
    },
    onModelCall: async (_callIndex, messages) => {
      seenInputs.push(messages.at(-1).content);
      return { text: "技能已就绪", toolCalls: [] };
    },
  });

  await h.runner.run(h.runtime, "/demo 整理代码");

  assert.equal(seenInputs.length, 1);
  assert.match(seenInputs[0], /<skill name="demo">/);
  assert.match(seenInputs[0], /技能正文：demo/);
  assert.match(seenInputs[0], /用户请求：\n整理代码/);
});
