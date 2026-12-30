import { test } from "node:test";
import assert from "node:assert/strict";
import { Session, UserInput } from "../src/session/index.ts";
import {
  ContextManager,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  estimateMessagesTokens,
  estimateTextTokens,
  isOmittedToolResult,
  truncateToolContent,
} from "../src/context/index.ts";

const SHORT = { maxOutputTokens: 100, safetyMarginTokens: 0 };

function toolTurn(id, content, { toolName = "read_file", args = { path: "a/b.ts" } } = {}) {
  return [
    { role: "user", content: `问 ${id}` },
    { role: "assistant", content: "", toolCalls: [{ id, name: toolName, arguments: args }] },
    { role: "tool", toolCallId: id, toolName, content },
  ];
}

test("token 估算与输入预算：计入工具定义并扣除输出预留与安全余量", () => {
  assert.equal(estimateTextTokens("abcd"), 1);
  assert.equal(estimateTextTokens("a b"), 0.75);
  assert.equal(estimateTextTokens("你好"), 2);

  const defaults = new ContextManager();
  const expectedMargin = Math.max(512, Math.floor(DEFAULT_CONTEXT_WINDOW * 0.05));
  assert.equal(
    defaults.getInputBudgetTokens(),
    DEFAULT_CONTEXT_WINDOW - DEFAULT_MAX_OUTPUT_TOKENS - expectedMargin,
  );

  const explicit = new ContextManager({
    contextWindow: 32000,
    maxOutputTokens: 4096,
    safetyMarginTokens: 1000,
  });
  assert.equal(explicit.getInputBudgetTokens(), 32000 - 4096 - 1000);

  // 小窗口下输出预留不超过窗口的 25%
  const small = new ContextManager({
    contextWindow: 4000,
    maxOutputTokens: 8192,
    safetyMarginTokens: 100,
  });
  assert.equal(small.getInputBudgetTokens(), 4000 - 1000 - 100);

  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "hi" },
  ];
  const noTools = explicit.buildRequest(messages, []);
  const withTools = explicit.buildRequest(messages, [
    {
      name: "read_file",
      description: "读取文件内容",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  ]);
  assert.ok(withTools.stats.rawEstimatedTokens > noTools.stats.rawEstimatedTokens);
  assert.ok(estimateMessagesTokens(messages) > 0);
});

test("setMaxOutputTokens 动态同步输出预留并受窗口上限约束", () => {
  const manager = new ContextManager({ contextWindow: 100000, safetyMarginTokens: 1000 });
  assert.equal(manager.getInputBudgetTokens(), 100000 - DEFAULT_MAX_OUTPUT_TOKENS - 1000);
  manager.setMaxOutputTokens(16384);
  assert.equal(manager.getInputBudgetTokens(), 100000 - 16384 - 1000);
  // 超过窗口 25% 时按上限预留
  manager.setMaxOutputTokens(60000);
  assert.equal(manager.getInputBudgetTokens(), 100000 - 25000 - 1000);
  manager.setMaxOutputTokens(undefined);
  assert.equal(manager.getInputBudgetTokens(), 100000 - DEFAULT_MAX_OUTPUT_TOKENS - 1000);
  manager.setMaxOutputTokens(0);
  assert.equal(manager.getInputBudgetTokens(), 100000 - DEFAULT_MAX_OUTPUT_TOKENS - 1000);
});

test("未超预算时原样返回消息，不触发任何裁剪", () => {
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "你好" },
    { role: "assistant", content: "在的" },
  ];
  const manager = new ContextManager({ contextWindow: DEFAULT_CONTEXT_WINDOW });
  const result = manager.buildRequest(messages);
  assert.equal(result.stats.overBudget, false);
  assert.equal(result.stats.droppedTurns, 0);
  assert.equal(result.stats.droppedMessages, 0);
  assert.equal(result.stats.prunedToolResults, 0);
  assert.equal(result.stats.omittedImages, 0);
  assert.equal(result.stats.requestMessages, messages.length);
  assert.equal(result.stats.totalMessages, messages.length);
  assert.equal(result.messages.length, messages.length);
  assert.equal(result.messages[1], messages[1]);
});

test("工具结果中间截断：保留开头与结尾并标注省略信息", () => {
  const content = `HEAD${"a".repeat(2000)}TAIL`;
  const result = truncateToolContent(content, 200);
  assert.equal(result.truncated, true);
  assert.ok(result.content.startsWith("HEAD"));
  assert.ok(result.content.endsWith("TAIL"));
  assert.ok(result.content.includes("工具输出过长已截断"));
  assert.ok(estimateTextTokens(result.content) <= 200);

  const untouched = truncateToolContent("short", 200);
  assert.equal(untouched.truncated, false);
  assert.equal(untouched.content, "short");
});

test("超预算时截断单条超长工具结果，且不修改会话历史", async () => {
  const content = "x".repeat(200_000);
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "读文件" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: {} }] },
    { role: "tool", toolCallId: "c1", toolName: "read_file", content },
  ];
  const snapshot = structuredClone(messages);
  const manager = new ContextManager({ contextWindow: 32000, ...SHORT });
  const result = manager.buildRequest(messages);

  assert.equal(result.stats.overBudget, false);
  assert.equal(result.stats.prunedToolResults, 1);
  assert.equal(result.stats.droppedMessages, 0);
  const toolMessage = result.messages[3];
  assert.ok(toolMessage.content.includes("工具输出过长已截断"));
  assert.equal(toolMessage.toolCallId, "c1");
  assert.equal(toolMessage.toolName, "read_file");
  // 原消息与输入数组保持不变
  assert.equal(messages[3].content.length, 200_000);
  assert.deepEqual(messages, snapshot);
});

test("预算不足时优先清理较早的工具结果，保留最近 K 条与 toolCallId 配对", () => {
  const content = "x".repeat(16000);
  const messages = [{ role: "system", content: "SYS" }];
  for (let i = 1; i <= 7; i += 1) {
    messages.push(...toolTurn(`c${i}`, content));
  }
  const snapshot = structuredClone(messages);
  const manager = new ContextManager({ contextWindow: 17600, ...SHORT });
  const result = manager.buildRequest(messages);

  assert.equal(result.stats.droppedMessages, 0);
  assert.equal(result.stats.droppedTurns, 0);
  assert.equal(result.stats.prunedToolResults, 3);

  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, 7);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(isOmittedToolResult(toolMessages[i]), true);
    assert.ok(toolMessages[i].content.includes("read_file"));
    assert.equal(toolMessages[i].toolCallId, `c${i + 1}`);
    assert.equal(toolMessages[i].toolName, "read_file");
  }
  for (let i = 3; i < 7; i += 1) {
    assert.equal(isOmittedToolResult(toolMessages[i]), false);
    assert.equal(toolMessages[i].content, content);
  }
  assert.deepEqual(messages, snapshot);
});

test("较早历史的工具结果清理不影响当前最新回合的观察结果", () => {
  const content = "x".repeat(16000);
  const messages = [{ role: "system", content: "SYS" }];
  for (let i = 1; i <= 6; i += 1) {
    messages.push(...toolTurn(`old${i}`, content));
  }
  messages.push({ role: "user", content: "当前回合" });
  messages.push({
    role: "assistant",
    content: "",
    toolCalls: [
      { id: "cur1", name: "read_file", arguments: { path: "a" } },
      { id: "cur2", name: "read_file", arguments: { path: "b" } },
    ],
  });
  messages.push({ role: "tool", toolCallId: "cur1", toolName: "read_file", content });
  messages.push({ role: "tool", toolCallId: "cur2", toolName: "read_file", content });

  const manager = new ContextManager({ contextWindow: 22000, ...SHORT });
  const result = manager.buildRequest(messages);

  assert.equal(result.stats.droppedTurns, 0);
  assert.ok(result.stats.prunedToolResults >= 1);
  const currentTools = result.messages
    .filter((message) => message.role === "tool")
    .slice(-2);
  for (const toolMessage of currentTools) {
    assert.equal(isOmittedToolResult(toolMessage), false);
    assert.equal(toolMessage.content, content);
  }
});

test("预算仍不足时按完整回合省略最早历史并插入省略说明", () => {
  const messages = [{ role: "system", content: "SYS" }];
  for (let i = 0; i < 6; i += 1) {
    messages.push({ role: "user", content: "u".repeat(1200) });
    messages.push({ role: "assistant", content: "a".repeat(1200) });
  }
  const snapshot = structuredClone(messages);
  const manager = new ContextManager({ contextWindow: 2200, ...SHORT });
  const result = manager.buildRequest(messages);

  assert.equal(result.stats.overBudget, false);
  assert.ok(result.stats.droppedTurns >= 1);
  assert.equal(result.stats.droppedMessages, result.stats.droppedTurns * 2);
  assert.equal(result.messages[0].role, "system");
  assert.equal(result.messages[0].content, "SYS");
  assert.equal(result.messages[1].role, "user");
  assert.ok(result.messages[1].content.includes("上下文已省略"));
  assert.ok(result.messages[1].content.includes(`${result.stats.droppedTurns} 个回合`));

  const retained = result.messages.slice(2);
  assert.equal(retained.length, (6 - result.stats.droppedTurns) * 2);
  assert.equal(retained[0].role, "user");
  assert.equal(retained[0].content, "u".repeat(1200));
  assert.equal(retained.at(-1).role, "assistant");
  assert.equal(retained.at(-1).content, "a".repeat(1200));
  assert.deepEqual(messages, snapshot);
});

test("工具图片合成消息不被当作回合起点，整回合丢弃保持协议配对", () => {
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "turn1-q" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: {} }] },
    { role: "tool", toolCallId: "c1", toolName: "read_file", content: "r".repeat(2000) },
    { role: "user", synthetic: "tool_image", content: "以下是工具返回的图片内容：\n- read_file：1 张" },
    { role: "assistant", content: "turn1-a" },
    { role: "user", content: "q".repeat(2000) },
    { role: "assistant", content: "turn2-a" },
  ];
  const manager = new ContextManager({ contextWindow: 1024, ...SHORT });
  const result = manager.buildRequest(messages);

  assert.equal(result.stats.droppedTurns, 1);
  assert.equal(result.stats.droppedMessages, 5);
  assert.deepEqual(
    result.messages.map((message) => message.role),
    ["system", "user", "user", "assistant"],
  );
  assert.ok(result.messages[1].content.includes("上下文已省略"));
  assert.equal(result.messages[2].content, "q".repeat(2000));
  assert.equal(result.messages[3].content, "turn2-a");
});

test("仅剩最新回合仍超预算时继续清理工具结果，至少保留最新一条", () => {
  const content = "x".repeat(6000);
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "跑一下" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "c1", name: "run_command", arguments: { command: "a" } },
        { id: "c2", name: "run_command", arguments: { command: "b" } },
        { id: "c3", name: "run_command", arguments: { command: "c" } },
      ],
    },
    { role: "tool", toolCallId: "c1", toolName: "run_command", content },
    { role: "tool", toolCallId: "c2", toolName: "run_command", content },
    { role: "tool", toolCallId: "c3", toolName: "run_command", content },
  ];
  const manager = new ContextManager({ contextWindow: 3000, ...SHORT });
  const result = manager.buildRequest(messages);

  assert.equal(result.stats.droppedTurns, 0);
  assert.equal(result.stats.prunedToolResults, 2);
  assert.equal(result.stats.overBudget, false);
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.equal(isOmittedToolResult(toolMessages[0]), true);
  assert.equal(isOmittedToolResult(toolMessages[1]), true);
  assert.equal(isOmittedToolResult(toolMessages[2]), false);
  assert.equal(toolMessages[2].content, content);
});

test("单条工具结果超过剩余预算时做最后兜底截断", () => {
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "big.txt" } }],
    },
    { role: "tool", toolCallId: "c1", toolName: "read_file", content: "x".repeat(8000) },
  ];
  const manager = new ContextManager({ contextWindow: 1200, ...SHORT });
  const result = manager.buildRequest(messages);

  assert.equal(result.stats.prunedToolResults, 1);
  assert.equal(result.stats.overBudget, false);
  const toolMessage = result.messages.find((message) => message.role === "tool");
  assert.ok(toolMessage.content.includes("工具输出过长已截断"));
  assert.equal(toolMessage.toolCallId, "c1");
  assert.ok(result.stats.estimatedTokens <= result.stats.inputBudgetTokens);
});

test("使用真实 usage 校准估算比例，小样本忽略", () => {
  const manager = new ContextManager({ contextWindow: 4000, ...SHORT });
  const messages = [
    { role: "system", content: "SYS" },
    { role: "user", content: "x".repeat(12000) },
  ];
  const before = manager.buildRequest(messages);
  assert.equal(before.stats.overBudget, false);
  assert.equal(before.stats.calibration, 1);

  manager.recordUsage(7200, before.stats.rawEstimatedTokens);
  const after = manager.buildRequest(messages);
  assert.equal(after.stats.calibration, 2);
  assert.equal(after.stats.overBudget, true);

  const fresh = new ContextManager();
  fresh.recordUsage(100, 100);
  assert.equal(fresh.buildRequest(messages).stats.calibration, 1);
});

test("Session.getContextStats 按当前窗口投影占用，切换模型不修改历史", () => {
  const session = new Session({
    toolRegistry: { list: () => [], get: () => undefined },
    systemPrompt: "SYS",
    contextWindow: 1_000_000,
    maxOutputTokens: 100,
  });
  const history = [];
  for (let i = 0; i < 10; i += 1) {
    history.push({ role: "user", content: "u".repeat(40000) });
    history.push({ role: "assistant", content: "a".repeat(40000) });
  }
  session.hydrate(history);
  const historyLength = session.messages.length;

  const large = session.getContextStats();
  assert.equal(large.contextWindow, 1_000_000);
  assert.equal(large.droppedTurns, 0);
  assert.ok(large.estimatedTokens > 100000);
  assert.equal(session.messages.length, historyLength);

  session.setContextWindow(32000);
  const small = session.getContextStats();
  assert.equal(small.contextWindow, 32000);
  assert.ok(small.droppedTurns >= 1);
  assert.ok(small.estimatedTokens <= small.inputBudgetTokens);
  assert.equal(session.messages.length, historyLength);

  session.setContextWindow(1_000_000);
  assert.equal(session.getContextStats().droppedTurns, 0);
});

test("Session 集成：请求按预算裁剪并记录日志，会话历史保持完整", async () => {
  const logs = [];
  const host = {
    workspaceRoot: "/workspace",
    async readFile() {
      return { content: "", totalLines: 0, truncated: false };
    },
    async writeFile(path) {
      return { path, bytes: 0, created: true };
    },
    async editFile(path) {
      return { path, replaced: 0 };
    },
    async runCommand() {
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
    async searchFiles() {
      return { files: [], matches: [], truncated: false };
    },
    async approve() {
      return true;
    },
    async askUser() {
      return { status: "declined" };
    },
    log(line) {
      logs.push(line);
    },
  };
  let captured;
  const model = {
    async complete(messages) {
      captured = structuredClone(messages);
      return { text: "好的", toolCalls: [] };
    },
  };
  const session = new Session({
    toolRegistry: { list: () => [], get: () => undefined },
    systemPrompt: "SYS",
    contextWindow: 2200,
    maxOutputTokens: 100,
  });
  const history = [];
  for (let i = 0; i < 6; i += 1) {
    history.push({ role: "user", content: "u".repeat(1200) });
    history.push({ role: "assistant", content: "a".repeat(1200) });
  }
  session.hydrate(history);
  await session.beginTurn(new UserInput("新问题")).run({
    permissionGate: host,
    interaction: host,
    toolEnv: host,
    log: (line) => logs.push(line),
    model,
    onEvent: () => {},
  });

  assert.ok(captured.length < session.messages.length);
  assert.equal(captured[0].content, "SYS");
  assert.ok(captured.some((message) => message.content.includes("上下文已省略")));
  assert.ok(captured.some((message) => message.content === "新问题"));
  // 会话完整历史保持不变，供 UI、持久化与下次请求重新投影（系统提示词独立保存，不占历史）
  assert.equal(session.messages.length, 12 + 2);
  assert.equal(session.messages.filter((message) => message.role === "user").length, 7);
  assert.equal(session.messages.at(-1).content, "好的");
  assert.ok(logs.some((line) => line.startsWith("[context]")));
});
