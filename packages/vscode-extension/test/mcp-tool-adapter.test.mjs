import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createMcpToolDefinition,
  exposeToolName,
  formatMcpResult,
  normalizeInputSchema,
} from "../src/mcp/tool-adapter.ts";

test("exposeToolName 清洗非法字符、空值兜底并按 64 字符截断加短哈希", () => {
  assert.equal(exposeToolName("my server", "read.file"), "mcp__my_server__read_file");
  assert.equal(exposeToolName("", ""), "mcp__unnamed__unnamed");

  const long = exposeToolName("server", "a".repeat(100));
  assert.equal(long.length, 64);
  assert.match(long, /_[0-9a-f]{8}$/);
  // 结果稳定且不同输入区分哈希
  assert.equal(long, exposeToolName("server", "a".repeat(100)));
  assert.notEqual(long, exposeToolName("server", "a".repeat(99)));
});

test("normalizeInputSchema 归一化根结构并移除 $schema", () => {
  assert.deepEqual(normalizeInputSchema(null), { type: "object", properties: {} });
  assert.deepEqual(normalizeInputSchema(["x"]), { type: "object", properties: {} });

  const schema = normalizeInputSchema({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  });
  assert.equal("$schema" in schema, false);
  assert.equal(schema.type, "object");
  assert.deepEqual(schema.properties, { query: { type: "string" } });
  assert.deepEqual(schema.required, ["query"]);

  // 缺失 type 时补 object
  assert.deepEqual(normalizeInputSchema({ properties: { a: {} } }), {
    type: "object",
    properties: { a: {} },
  });
  // 无法识别的根结构降级为宽松空对象
  assert.deepEqual(normalizeInputSchema({ type: "string" }), {
    type: "object",
    properties: {},
    additionalProperties: true,
  });
  // 非 object 但带有 properties 时保留 properties 并强制 object
  assert.deepEqual(normalizeInputSchema({ type: "array", properties: { a: {} } }), {
    type: "object",
    properties: { a: {} },
  });
});

test("formatMcpResult 映射文本、图片、资源与结构化内容", () => {
  const result = formatMcpResult({
    content: [
      { type: "text", text: "hello" },
      { type: "image", data: "AAA", mimeType: "image/png" },
      { type: "resource", resource: { text: "res-text" } },
      { type: "resource", resource: { uri: "file:///a.txt" } },
      { type: "resource_link", name: "doc", uri: "https://example.test" },
      { type: "image", data: "missing-mime" },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.images, [{ dataUrl: "data:image/png;base64,AAA" }]);
  assert.match(result.content, /hello/);
  assert.match(result.content, /res-text/);
  assert.match(result.content, /\[resource\] file:\/\/\/a\.txt/);
  assert.match(result.content, /doc: https:\/\/example\.test/);
  assert.match(result.content, /无法解析的图片内容/);

  assert.equal(formatMcpResult({ content: [{ type: "text", text: "x" }], isError: true }).ok, false);
});

test("formatMcpResult 结构化内容兜底、空结果与超长截断", () => {
  assert.equal(
    formatMcpResult({ content: [], structuredContent: { a: 1 } }).content,
    JSON.stringify({ a: 1 }, null, 2),
  );

  const circular = {};
  circular.self = circular;
  assert.match(formatMcpResult({ content: [], structuredContent: circular }).content, /\[object Object\]/);

  const empty = { content: [] };
  assert.equal(formatMcpResult(empty).content, JSON.stringify(empty));

  const long = formatMcpResult({ content: [{ type: "text", text: "a".repeat(60001) }] });
  assert.ok(long.content.endsWith("…(MCP 结果已截断)"));
  assert.equal(long.content.length, 60000 + "\n…(MCP 结果已截断)".length);
});

test("createMcpToolDefinition 组装描述、审批策略与参数预览", () => {
  const tool = {
    name: "search",
    description: "搜索网页",
    inputSchema: { $schema: "x", type: "object", properties: { q: { type: "string" } } },
    annotations: { readOnlyHint: true },
  };
  const def = createMcpToolDefinition("srv", true, tool, () => undefined);
  assert.equal(def.spec.name, "mcp__srv__search");
  assert.equal(def.spec.description, "[MCP srv] 搜索网页");
  assert.deepEqual(def.permission, { risk: "read", kind: "mcp" });
  assert.equal("$schema" in def.spec.parameters, false);

  const untrusted = createMcpToolDefinition("srv", false, tool, () => undefined);
  assert.deepEqual(untrusted.permission, { risk: "ask", kind: "mcp" });
  const writable = createMcpToolDefinition(
    "srv",
    true,
    { ...tool, annotations: {} },
    () => undefined,
  );
  assert.deepEqual(writable.permission, { risk: "ask", kind: "mcp" });

  const fallbackDesc = createMcpToolDefinition(
    "srv",
    false,
    { name: "plain", description: "" },
    () => undefined,
  );
  assert.equal(fallbackDesc.spec.description, "[MCP srv] plain");

  const approval = def.describeApproval({ q: "hi" });
  assert.equal(approval.summary, "调用 MCP 工具：mcp__srv__search");
  assert.equal(approval.preview, JSON.stringify({ q: "hi" }, null, 2));

  const bigPreview = def.describeApproval({ q: "x".repeat(1000) }).preview;
  assert.ok(bigPreview.endsWith("…(参数已截断)"));
  assert.equal(bigPreview.length, 800 + "\n…(参数已截断)".length);
});

test("createMcpToolDefinition 执行：未连接报错、结果格式化与错误包装", async () => {
  const tool = { name: "echo", description: "回声" };
  const disconnected = createMcpToolDefinition("srv", false, tool, () => undefined);
  await assert.rejects(
    () => disconnected.execute({ a: 1 }, {}),
    /MCP 服务器 srv 未连接/,
  );

  const calls = [];
  const client = {
    async callTool(name, args, options) {
      calls.push({ name, args, options });
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  const connected = createMcpToolDefinition("srv", false, tool, () => client);
  const result = await connected.execute({ a: 1 }, {});
  assert.deepEqual(result, { ok: true, content: "ok" });
  assert.deepEqual(calls[0], { name: "echo", args: { a: 1 }, options: {} });

  const signal = new AbortController().signal;
  await connected.execute({ a: 2 }, { signal });
  assert.equal(calls[1].options.signal, signal);

  const abortError = Object.assign(new Error("已取消"), { name: "AbortError" });
  const aborting = createMcpToolDefinition("srv", false, tool, () => ({
    async callTool() {
      throw abortError;
    },
  }));
  await assert.rejects(
    () => aborting.execute({}, {}),
    (error) => error === abortError && error.name === "AbortError",
  );

  const failing = createMcpToolDefinition("srv", false, tool, () => ({
    async callTool() {
      throw new Error("boom");
    },
  }));
  await assert.rejects(() => failing.execute({}, {}), /MCP 工具调用失败（srv\/echo）：boom/);
});
