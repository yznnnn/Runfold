import { test } from "node:test";
import assert from "node:assert/strict";
import { Session, UserInput, buildModelHistory } from "../src/session/index.ts";

function createRegistry(tools) {
  return {
    list: () => tools,
    get: (name) => tools.find((tool) => tool.spec.name === name),
  };
}

function createSession({ tools = [], toolRegistry, ...rest }) {
  return new Session({ toolRegistry: toolRegistry ?? createRegistry(tools), ...rest });
}

/** 按脚本依次返回响应的假模型，记录每次请求的 messages 与 tools 快照 */
function scriptedModel(responses) {
  const model = {
    requests: [],
    index: 0,
    async complete(messages, tools, options) {
      model.requests.push({
        messages: structuredClone(messages),
        tools: structuredClone(tools),
      });
      const next = responses[model.index];
      model.index += 1;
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

function createHost(overrides = {}) {
  const approvals = [];
  const authorizations = [];
  const calls = { writeFile: [], runCommand: [] };
  const host = {
    workspaceRoot: "/workspace",
    async readFile() {
      return { content: "", totalLines: 0, truncated: false };
    },
    async writeFile(path, content) {
      calls.writeFile.push({ path, content });
      return { path, bytes: content.length, created: true };
    },
    async editFile(path) {
      return { path, replaced: 1 };
    },
    async runCommand(command) {
      calls.runCommand.push(command);
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
    async searchFiles() {
      return { files: [], matches: [], truncated: false };
    },
    async authorize(request) {
      authorizations.push(request);
      return { decision: "allow", source: "readonly" };
    },
    async approve(request) {
      approvals.push(request);
      return true;
    },
    async askUser() {
      return { status: "declined" };
    },
    ...overrides,
  };
  return { host, approvals, authorizations, calls };
}

/** 把宿主对象拆成回合所需的窄端口（测试里同一个宿主实现全部端口） */
function turnParams(host) {
  return {
    permissionGate: host,
    interaction: host,
    toolEnv: host,
    log: (line) => host.log?.(line),
  };
}

function customTool(name, { execute, describeApproval } = {}) {
  return {
    spec: {
      name,
      description: name,
      parameters: { type: "object", properties: {} },
    },
    ...(describeApproval ? { describeApproval } : {}),
    execute: execute ?? (async () => ({ ok: true, content: `ran ${name}` })),
  };
}

function requireAsk(host) {
  host.authorize = async () => ({ decision: "ask", source: "mode" });
}

test("纯文本回复：事件顺序与消息写入", async () => {
  const model = scriptedModel([{ text: "完成了" }]);
  const { host } = createHost();
  const session = createSession({ tools: [], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("你好"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.deepEqual(
    events.map((event) => event.type),
    ["assistant_start", "text_delta", "done"],
  );
  assert.equal(events[0].step, 0);
  assert.equal(events[1].delta, "完成了");
  assert.deepEqual(events[2], { type: "done", finishReason: "completed" });
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(session.messages[1].content, "完成了");
});

test("工具调用：审批通过后执行工具并在下一步结束", async () => {
  const executed = [];
  const writeTool = customTool("write_file", {
    describeApproval: (args) => ({
      summary: `写入文件：${args.path}（${String(args.content).length} 字符）`,
      preview: String(args.content),
    }),
    execute: async (args) => {
      executed.push(args);
      return { ok: true, content: '{"written":true}' };
    },
  });
  const model = scriptedModel([
    {
      text: "先写文件",
      toolCalls: [
        { id: "c1", name: "write_file", arguments: { path: "a.txt", content: "hello" } },
      ],
    },
    { text: "写好了" },
  ]);
  const { host, approvals } = createHost();
  requireAsk(host);
  const session = createSession({ tools: [writeTool], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("写个文件"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.deepEqual(
    events.map((event) => event.type),
    [
      "assistant_start",
      "text_delta",
      "tool_start",
      "tool_result",
      "assistant_start",
      "text_delta",
      "done",
    ],
  );
  assert.equal(events[4].step, 1);
  const toolResult = events[3];
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.name, "write_file");
  assert.deepEqual(toolResult.arguments, { path: "a.txt", content: "hello" });

  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].toolName, "write_file");
  assert.equal(approvals[0].summary, "写入文件：a.txt（5 字符）");
  assert.equal(approvals[0].preview, "hello");
  assert.deepEqual(executed, [{ path: "a.txt", content: "hello" }]);

  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user", "assistant", "tool", "assistant"],
  );
  assert.equal(session.messages[2].toolCallId, "c1");
  assert.equal(session.messages[2].content, toolResult.content);
  assert.deepEqual(
    model.requests[1].messages.map((message) => message.role),
    ["system", "user", "assistant", "tool"],
  );
});

test("审批拒绝：记录失败结果并继续循环", async () => {
  const writeTool = customTool("write_file");
  const model = scriptedModel([
    {
      text: "写入",
      toolCalls: [
        { id: "c1", name: "write_file", arguments: { path: "a.txt", content: "hello" } },
      ],
    },
    { text: "好的，不写" },
  ]);
  const { host, approvals } = createHost();
  requireAsk(host);
  host.approve = async (request) => {
    approvals.push(request);
    return false;
  };
  const session = createSession({ tools: [writeTool], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("写个文件"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.deepEqual(
    events.map((event) => event.type),
    ["assistant_start", "text_delta", "tool_result", "assistant_start", "text_delta", "done"],
  );
  const toolResult = events[2];
  assert.equal(toolResult.ok, false);
  assert.equal(toolResult.content, '{"error":"用户拒绝了此操作。"}');
  assert.deepEqual(toolResult.arguments, { path: "a.txt", content: "hello" });
  assert.equal(approvals.length, 1);
  assert.equal(session.messages[2].role, "tool");
  assert.equal(session.messages[2].content, '{"error":"用户拒绝了此操作。"}');
  assert.deepEqual(events.at(-1), { type: "done", finishReason: "completed" });
});

test("未知工具与工具抛错：以失败结果回传并继续循环", async () => {
  const explode = customTool("explode", {
    execute: async () => {
      throw new Error("炸了");
    },
  });
  const model = scriptedModel([
    {
      toolCalls: [
        { id: "c1", name: "missing", arguments: { a: 1 } },
        { id: "c2", name: "explode", arguments: {} },
      ],
    },
    { text: "结束" },
  ]);
  const { host, approvals } = createHost();
  const session = createSession({ tools: [explode], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("试试"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.equal(approvals.length, 0);
  const toolResults = events.filter((event) => event.type === "tool_result");
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[0].ok, false);
  assert.equal(toolResults[0].content, '{"error":"未知工具：missing"}');
  assert.deepEqual(toolResults[0].arguments, { a: 1 });
  assert.equal(toolResults[1].ok, false);
  assert.equal(JSON.parse(toolResults[1].content).error, "炸了");
  assert.deepEqual(events.at(-1), { type: "done", finishReason: "completed" });
});

test("abort：预取消不调用模型；流式中取消以 aborted 结束", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const model = scriptedModel([{ text: "不会调用" }]);
  const { host } = createHost();
  const session = createSession({ tools: [], systemPrompt: "SYS" });
  const preEvents = [];
  await session.beginTurn(new UserInput("你好")).run({
    ...turnParams(host),
    model,
    signal: preAborted.signal,
    onEvent: (event) => preEvents.push(event),
  });
  assert.deepEqual(preEvents, [{ type: "aborted" }]);
  assert.equal(model.index, 0);

  const controller = new AbortController();
  const midway = scriptedModel([
    (messages, tools, options) => {
      options.onTextDelta("半截");
      controller.abort();
      return { text: "半截", toolCalls: [] };
    },
  ]);
  const events = [];
  const midwaySession = createSession({ tools: [], systemPrompt: "SYS" });
  await midwaySession.beginTurn(new UserInput("你好")).run({
    host,
    model: midway,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
  });
  assert.deepEqual(
    events.map((event) => event.type),
    ["assistant_start", "text_delta", "aborted"],
  );
  assert.deepEqual(
    midwaySession.messages.map((message) => message.role),
    ["user"],
  );
});

test("审批中取消：回滚当前步骤，内存上下文不残留未配对工具调用", async () => {
  const readTool = customTool("read_file");
  const writeTool = customTool("write_file");
  const controller = new AbortController();
  const model = scriptedModel([
    { toolCalls: [{ id: "c1", name: "read_file", arguments: {} }] },
    {
      text: "继续",
      toolCalls: [
        { id: "c2", name: "read_file", arguments: {} },
        { id: "c3", name: "write_file", arguments: { path: "a.txt", content: "x" } },
      ],
    },
  ]);
  const { host } = createHost();
  host.authorize = async (request) =>
    request.toolName === "read_file"
      ? { decision: "allow", source: "readonly" }
      : { decision: "ask", source: "mode" };
  host.approve = async () => {
    controller.abort();
    return true;
  };
  const session = createSession({ tools: [readTool, writeTool], systemPrompt: "SYS" });
  const events = [];
  await session.beginTurn(new UserInput("开始")).run({
    ...turnParams(host),
    model,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
  });

  assert.equal(events.at(-1).type, "aborted");
  // 第一个 Step 已完整结束并被记录器正常关闭，保留；第二个 Step 被中断整体回滚
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user", "assistant", "tool"],
  );
  assert.equal(session.messages[1].toolCalls[0].id, "c1");
  assert.equal(session.messages[2].toolCallId, "c1");
});

test("工具执行后中止：整步回滚与记录器标记的中断步骤保持一致", async () => {
  const controller = new AbortController();
  const ping = customTool("ping", {
    execute: async () => {
      controller.abort();
      return { ok: true, content: "pong" };
    },
  });
  const model = scriptedModel([
    { toolCalls: [{ id: "c1", name: "ping", arguments: {} }] },
    { text: "不会调用" },
  ]);
  const { host } = createHost();
  const session = createSession({ tools: [ping], systemPrompt: "SYS" });
  const events = [];
  await session.beginTurn(new UserInput("跑")).run({
    ...turnParams(host),
    model,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
  });

  assert.equal(events.at(-1).type, "aborted");
  // 该 Step 未进入下一轮 assistant_start 即被中断，记录器会跳过它，内存上下文同样回滚
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user"],
  );
});

test("步骤不设上限：持续执行直到模型返回无工具调用的最终回复", async () => {
  const ping = customTool("ping");
  const steps = Array.from({ length: 15 }, (_, index) => ({
    toolCalls: [{ id: `c${index}`, name: "ping", arguments: { index } }],
  }));
  const model = scriptedModel([...steps, { text: "完成" }]);
  const { host } = createHost();
  const session = createSession({ tools: [ping], systemPrompt: "SYS" });
  const events = [];
  await session.beginTurn(new UserInput("一直调用直到完成")).run({
    ...turnParams(host),
    model,
    onEvent: (event) => events.push(event),
  });

  assert.equal(model.index, 16);
  assert.equal(events.filter((event) => event.type === "assistant_start").length, 16);
  assert.deepEqual(events.at(-1), { type: "done", finishReason: "completed" });
  assert.equal(session.messages.filter((message) => message.role === "tool").length, 15);
});

test("重复调用保护：连续相同工具调用且结果相同则停止本轮", async () => {
  const ping = customTool("ping");
  const repeat = { toolCalls: [{ id: "c", name: "ping", arguments: { x: 1 } }] };
  const model = scriptedModel([repeat, repeat, repeat, { text: "不会执行到这里" }]);
  const { host } = createHost();
  const session = createSession({ tools: [ping], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("循环调用"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.equal(model.index, 3);
  const last = events.at(-1);
  assert.equal(last.type, "error");
  assert.match(last.message, /避免死循环/);
  // 被中断的最后一个 Step 会被记录器标记为 interrupted 并在重放时跳过，内存上下文同步回滚
  assert.equal(session.messages.filter((message) => message.role === "tool").length, 2);
  assert.equal(session.messages.filter((message) => message.role === "assistant").length, 2);
  assert.equal(session.messages.at(-1).role, "tool");
});

test("图片上下文治理：只保留最近 N 张原图，关闭视觉时全部替换为占位", async () => {
  const imageA = { name: "a.png", dataUrl: "data:image/png;base64,AAA", width: 10, height: 10 };
  const imageB = { name: "b.png", dataUrl: "data:image/png;base64,BBB", width: 20, height: 20 };
  const model = scriptedModel([{ text: "一" }, { text: "二" }, { text: "三" }]);
  const { host } = createHost();
  const session = createSession({
    tools: [],
    systemPrompt: "SYS",
    maxContextImages: 1,
  });
  const onEvent = () => {};

  await session.beginTurn(new UserInput("第一张", [imageA])).run({ ...turnParams(host), model, onEvent });
  assert.equal(model.requests[0].messages[1].images.length, 1);
  assert.equal(model.requests[0].messages[1].content, "第一张");

  await session.beginTurn(new UserInput("第二张", [imageB])).run({ ...turnParams(host), model, onEvent });
  const secondRequest = model.requests[1].messages;
  assert.equal(secondRequest[1].images, undefined);
  assert.equal(
    secondRequest[1].content,
    "第一张\n\n[图片已省略：共 1 张（a.png 10×10）；仅保留最近 1 张原图]",
  );
  assert.equal(secondRequest[3].images.length, 1);
  assert.deepEqual(secondRequest[3].images[0], imageB);

  session.setSupportsVision(false);
  await session.beginTurn(new UserInput("第三张")).run({ ...turnParams(host), model, onEvent });
  const thirdRequest = model.requests[2].messages;
  assert.equal(thirdRequest[1].images, undefined);
  assert.equal(thirdRequest[3].images, undefined);
  assert.equal(
    thirdRequest[1].content,
    "第一张\n\n[图片已省略：当前模型未启用视觉输入，本消息共 1 张（a.png 10×10）]",
  );
  assert.equal(
    thirdRequest[3].content,
    "第二张\n\n[图片已省略：当前模型未启用视觉输入，本消息共 1 张（b.png 20×20）]",
  );
  // 裁剪只作用于发给模型的快照，不破坏会话内保存的历史
  assert.equal(session.messages[0].images.length, 1);
});

test("工具返回图片时追加带图片说明的 user 消息", async () => {
  const image = { name: "shot.png", dataUrl: "data:image/png;base64,AAA", width: 1, height: 1 };
  const shot = customTool("shot", {
    execute: async () => ({ ok: true, content: "已截图", images: [image] }),
  });
  const model = scriptedModel([
    { toolCalls: [{ id: "c1", name: "shot", arguments: {} }] },
    { text: "看到了" },
  ]);
  const { host } = createHost();
  const session = createSession({ tools: [shot], systemPrompt: "SYS" });
  await session.beginTurn(new UserInput("截个图")).run({ ...turnParams(host), model, onEvent: () => {} });

  const imageMessage = model.requests[1].messages.at(-1);
  assert.equal(imageMessage.role, "user");
  assert.equal(imageMessage.content, "以下是工具返回的图片内容：\n- shot：1 张");
  assert.equal(imageMessage.images.length, 1);
  assert.deepEqual(imageMessage.images[0], image);
});

test("审批摘要：工具自带描述优先，未提供描述时回退通用文案", async () => {
  const runTool = customTool("run_command", {
    describeApproval: (args) => ({ summary: `执行命令：${args.command}` }),
  });
  const custom = customTool("custom_approval_tool");
  const model = scriptedModel([
    { toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "echo ok" } }] },
    {
      toolCalls: [
        { id: "c2", name: "custom_approval_tool", arguments: { foo: "bar" } },
      ],
    },
    { text: "结束" },
  ]);
  const { host, approvals } = createHost();
  requireAsk(host);
  const session = createSession({ tools: [runTool, custom], systemPrompt: "SYS" });
  await session.beginTurn(new UserInput("跑一下")).run({ ...turnParams(host), model, onEvent: () => {} });

  assert.equal(approvals.length, 2);
  assert.equal(approvals[0].summary, "执行命令：echo ok");
  assert.equal(approvals[0].preview, undefined);
  assert.equal(approvals[1].summary, "调用工具 custom_approval_tool");
});

test("hydrate / setSystemPrompt / ToolRegistry 动态变化与会话状态同步", async () => {
  const registry = {
    tools: [customTool("old")],
    list() {
      return this.tools;
    },
    get(name) {
      return this.tools.find((tool) => tool.spec.name === name);
    },
  };
  const session = createSession({
    toolRegistry: registry,
    systemPrompt: "SYS_A",
  });
  assert.equal(session.systemPrompt, "SYS_A");
  assert.deepEqual(session.messages, []);

  session.setSystemPrompt("SYS_B");
  assert.equal(session.systemPrompt, "SYS_B");

  session.hydrate([
    { role: "user", content: "历史问题" },
    { role: "assistant", content: "历史回答" },
    { role: "system", content: "旧系统提示词" },
  ]);
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(session.messages[0].content, "历史问题");

  const ping = customTool("ping", {
    execute: async () => ({ ok: true, content: "pong" }),
  });
  registry.tools = [ping];
  const model = scriptedModel([
    { toolCalls: [{ id: "x1", name: "ping", arguments: {} }] },
    { text: "完成" },
  ]);
  const { host } = createHost();
  const events = [];
  await session
    .beginTurn(new UserInput("再来"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.deepEqual(
    model.requests[0].tools.map((tool) => tool.name),
    ["ping"],
  );
  // 系统提示词独立于历史保存，投影时注入请求最前面
  assert.equal(model.requests[0].messages[0].role, "system");
  assert.equal(model.requests[0].messages[0].content, "SYS_B");
  assert.equal(
    events.some(
      (event) => event.type === "tool_result" && event.ok && event.content === "pong",
    ),
    true,
  );
});

test("自动允许：跳过审批并在 tool_start 标记判定来源与理由", async () => {
  const writeTool = customTool("write_file", {
    execute: async () => ({ ok: true, content: '{"written":true}' }),
  });
  const model = scriptedModel([
    {
      toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "a.txt" } }],
    },
    { text: "完成" },
  ]);
  const { host, approvals, authorizations } = createHost();
  host.authorize = async (request) => {
    authorizations.push(request);
    return { decision: "allow", source: "judge", reason: "工作区内的常规编辑" };
  };
  const session = createSession({ tools: [writeTool], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("改下文件"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.equal(authorizations.length, 1);
  assert.equal(authorizations[0].toolName, "write_file");
  assert.equal(approvals.length, 0);
  const toolStart = events.find((event) => event.type === "tool_start");
  assert.deepEqual(toolStart.permission, {
    source: "judge",
    reason: "工作区内的常规编辑",
  });
  const toolResult = events.find((event) => event.type === "tool_result");
  assert.equal(toolResult.ok, true);
});

test("权限策略拒绝：不执行工具并把拒绝原因回传给模型", async () => {
  const executed = [];
  const dangerTool = customTool("danger", {
    execute: async () => {
      executed.push("should-not-run");
      return { ok: true, content: "ran" };
    },
  });
  const model = scriptedModel([
    { toolCalls: [{ id: "c1", name: "danger", arguments: {} }] },
    { text: "好吧" },
  ]);
  const { host, approvals } = createHost();
  host.authorize = async () => ({
    decision: "deny",
    source: "rule",
    reason: "危险命令",
  });
  const session = createSession({ tools: [dangerTool], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("试试"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.equal(executed.length, 0);
  assert.equal(approvals.length, 0);
  assert.equal(events.some((event) => event.type === "tool_start"), false);
  const toolResult = events.find((event) => event.type === "tool_result");
  assert.equal(toolResult.ok, false);
  assert.deepEqual(JSON.parse(toolResult.content), {
    error: "权限策略拒绝了此操作。",
    reason: "危险命令",
  });
  assert.equal(session.messages.at(-2).role, "tool");
});

test("权限判定异常时按拒绝处理，不执行工具", async () => {
  const executed = [];
  const writeTool = customTool("write_file", {
    execute: async () => {
      executed.push("write");
      return { ok: true, content: "ok" };
    },
  });
  const model = scriptedModel([
    { toolCalls: [{ id: "c1", name: "write_file", arguments: {} }] },
    { text: "结束" },
  ]);
  const { host } = createHost();
  host.authorize = async () => {
    throw new Error("判定服务异常");
  };
  const session = createSession({ tools: [writeTool], systemPrompt: "SYS" });
  const events = [];
  await session
    .beginTurn(new UserInput("写文件"))
    .run({ ...turnParams(host), model, onEvent: (event) => events.push(event) });

  assert.equal(executed.length, 0);
  const toolResult = events.find((event) => event.type === "tool_result");
  assert.equal(toolResult.ok, false);
  assert.match(toolResult.content, /权限判定失败/);
});

test("buildModelHistory 还原用户、助手、工具与工具图片消息并跳过中断步骤", () => {
  const history = buildModelHistory([
    { type: "user", turnId: "t1", ts: 1, content: "问题" },
    {
      type: "step",
      turnId: "t1",
      index: 0,
      startedAt: 2,
      endedAt: 3,
      content: "回答",
      toolCalls: [
        {
          id: "c1",
          name: "read_file",
          arguments: { path: "a.png" },
          status: "done",
          result: "ok",
          images: [{ dataUrl: "data:image/png;base64,AAA", name: "a.png" }],
        },
      ],
    },
    {
      type: "step",
      turnId: "t2",
      index: 0,
      startedAt: 4,
      endedAt: 5,
      interrupted: true,
      content: "中断",
    },
  ]);
  assert.equal(history.length, 4);
  assert.equal(history[0].role, "user");
  assert.equal(history[1].role, "assistant");
  assert.equal(history[1].toolCalls[0].id, "c1");
  assert.equal(history[2].role, "tool");
  assert.equal(history[2].toolCallId, "c1");
  assert.equal(history[3].role, "user");
  assert.equal(history[3].synthetic, "tool_image");
  assert.equal(history[3].images[0].dataUrl, "data:image/png;base64,AAA");
});
