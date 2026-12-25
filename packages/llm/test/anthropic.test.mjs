import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createModelClient, AnthropicModelClient } from "../src/index.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function baseUsage(overrides = {}) {
  return {
    input_tokens: 10,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 4,
    cache_creation: null,
    inference_geo: null,
    output_tokens_details: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
    ...overrides,
  };
}

function messageStart(usage = baseUsage()) {
  return {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [],
      container: null,
      diagnostics: null,
      stop_details: null,
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  };
}

function messageEnd(stopReason = "end_turn", usageOverrides = {}) {
  return [
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null, stop_details: null, container: null },
      usage: {
        output_tokens: 5,
        input_tokens: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        output_tokens_details: null,
        server_tool_use: null,
        ...usageOverrides,
      },
    },
    { type: "message_stop" },
  ];
}

function sseResponse(events) {
  const body = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function textEvents(text) {
  return [
    messageStart(baseUsage({ input_tokens: 3, cache_read_input_tokens: 0 })),
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    ...messageEnd("end_turn", { output_tokens: 1 }),
  ];
}

test("工厂按 provider 分发到 Anthropic 适配器", () => {
  const client = createModelClient({
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-5",
    searchProvider: "off",
    supportsVision: true,
    contextWindow: 200000,
  });
  assert.equal(client instanceof AnthropicModelClient, true);
});

test("流式响应：thinking/text 增量回调与用量归一化", async () => {
  globalThis.fetch = async () =>
    sseResponse([
      messageStart(),
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先想" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "你好" } },
      { type: "content_block_stop", index: 1 },
      ...messageEnd("end_turn", {
        output_tokens: 5,
        output_tokens_details: { thinking_tokens: 2 },
      }),
    ]);

  const client = new AnthropicModelClient({
    baseUrl: "https://example.test",
    apiKey: "sk-ant-test",
    model: "claude-test",
  });
  const textDeltas = [];
  const reasoningDeltas = [];
  const response = await client.complete([{ role: "user", content: "hi" }], [], {
    onTextDelta: (delta) => textDeltas.push(delta),
    onReasoningDelta: (delta) => reasoningDeltas.push(delta),
  });

  assert.equal(reasoningDeltas.join(""), "先想");
  assert.equal(textDeltas.join(""), "你好");
  assert.equal(response.text, "你好");
  assert.equal(response.reasoning, "先想");
  assert.deepEqual(response.toolCalls, []);
  assert.deepEqual(response.usage, {
    promptTokens: 14,
    completionTokens: 5,
    reasoningTokens: 2,
    cachedTokens: 4,
    totalTokens: 19,
  });
});

test("流式工具调用：input_json_delta 拼装为参数对象", async () => {
  globalThis.fetch = async () =>
    sseResponse([
      messageStart(baseUsage({ cache_read_input_tokens: 0 })),
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"pa' },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: 'th":"a.ts"}' },
      },
      { type: "content_block_stop", index: 0 },
      ...messageEnd("tool_use"),
    ]);

  const client = new AnthropicModelClient({
    baseUrl: "https://example.test",
    apiKey: "sk-ant-test",
    model: "claude-test",
  });
  const response = await client.complete([{ role: "user", content: "hi" }], [], {});
  assert.deepEqual(response.toolCalls, [
    { id: "toolu_1", name: "read_file", arguments: { path: "a.ts" } },
  ]);
});

test("请求映射：system、图片编号、工具定义与连续 user 消息合并", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = {
      url: String(url),
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    };
    return sseResponse(textEvents("ok"));
  };
  const client = new AnthropicModelClient({
    baseUrl: "https://example.test/v1",
    apiKey: "sk-ant-test",
    model: "claude-test",
  });
  const messages = [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: "看图",
      images: [{ name: "a.png", dataUrl: "data:image/png;base64,AAA" }],
    },
    {
      role: "assistant",
      content: "",
      reasoning: "思考",
      toolCalls: [
        { id: "c1", name: "read_file", arguments: { path: "a.ts" } },
        { id: "c2", name: "read_file", arguments: { path: "b.ts" } },
      ],
    },
    { role: "tool", toolCallId: "c1", toolName: "read_file", content: '{"ok":true}' },
    { role: "tool", toolCallId: "c2", toolName: "read_file", content: '{"error":"拒绝"}' },
    {
      role: "user",
      synthetic: "tool_image",
      content: "工具调用返回图片",
      images: [{ name: "b.jpg", dataUrl: "data:image/jpeg;base64,BBB" }],
    },
  ];
  const tools = [
    {
      name: "read_file",
      description: "读文件",
      parameters: { type: "object", properties: {} },
    },
  ];

  await client.complete(messages, tools, {});

  assert.equal(captured.url, "https://example.test/v1/messages");
  assert.equal(captured.headers.get("authorization"), "Bearer sk-ant-test");
  assert.equal(captured.body.model, "claude-test");
  assert.equal(captured.body.max_tokens, 8192);
  assert.equal(captured.body.stream, true);
  assert.equal(captured.body.system, "sys");
  assert.deepEqual(captured.body.tool_choice, { type: "auto" });
  assert.equal(captured.body.tools[0].name, "read_file");
  assert.equal(captured.body.tools[0].input_schema.type, "object");

  assert.equal(captured.body.messages.length, 3);
  assert.deepEqual(captured.body.messages[0], {
    role: "user",
    content: [
      { type: "text", text: "[图片 1]" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "AAA" },
      },
      { type: "text", text: "看图" },
    ],
  });
  assert.deepEqual(captured.body.messages[1], {
    role: "assistant",
    content: [
      { type: "tool_use", id: "c1", name: "read_file", input: { path: "a.ts" } },
      { type: "tool_use", id: "c2", name: "read_file", input: { path: "b.ts" } },
    ],
  });
  assert.deepEqual(captured.body.messages[2], {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "c1", content: '{"ok":true}' },
      { type: "tool_result", tool_use_id: "c2", content: '{"error":"拒绝"}', is_error: true },
      { type: "text", text: "[图片 1]" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "BBB" },
      },
      { type: "text", text: "工具调用返回图片" },
    ],
  });
});

test("多步工具循环：带 thinking 的 assistant 内容块原样回传以获得签名校验", async () => {
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) {
      return sseResponse([
        messageStart(baseUsage({ cache_read_input_tokens: 0 })),
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想一想" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "toolu_9", name: "read_file", input: {} },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"path":"a.ts"}' },
        },
        { type: "content_block_stop", index: 1 },
        ...messageEnd("tool_use"),
      ]);
    }
    return sseResponse(textEvents("完成"));
  };

  const client = new AnthropicModelClient({
    baseUrl: "https://example.test",
    apiKey: "sk-ant-test",
    model: "claude-test",
  });
  const tools = [{ name: "read_file", description: "读文件", parameters: { type: "object", properties: {} } }];
  const first = await client.complete(
    [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ],
    tools,
    {},
  );
  assert.equal(first.reasoning, "想一想");
  assert.equal(first.toolCalls[0].id, "toolu_9");

  const second = await client.complete(
    [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: first.text,
        reasoning: first.reasoning,
        toolCalls: first.toolCalls,
      },
      { role: "tool", toolCallId: "toolu_9", toolName: "read_file", content: '{"ok":true}' },
    ],
    tools,
    {},
  );
  assert.equal(second.text, "完成");
  const assistant = requests[1].messages[1];
  assert.equal(assistant.role, "assistant");
  assert.deepEqual(assistant.content, [
    { type: "thinking", thinking: "想一想", signature: "sig-1" },
    { type: "tool_use", id: "toolu_9", name: "read_file", input: { path: "a.ts" } },
  ]);
  assert.deepEqual(requests[1].messages[2], {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_9", content: '{"ok":true}' }],
  });
});

test("HTTP 错误转换为带状态码的异常", async () => {
  globalThis.fetch = async () =>
    new Response("invalid x-api-key", { status: 401, statusText: "Unauthorized" });
  const client = new AnthropicModelClient({
    baseUrl: "https://example.test",
    apiKey: "sk-ant-test",
    model: "claude-test",
  });

  await assert.rejects(
    () => client.complete([{ role: "user", content: "hi" }], [], {}),
    /模型请求失败（HTTP 401）：invalid x-api-key/,
  );
});

test("未配置 API Key 时不发送 Authorization 头", async () => {
  let captured;
  globalThis.fetch = async (_url, init) => {
    captured = { headers: new Headers(init.headers) };
    return sseResponse(textEvents("ok"));
  };
  const client = new AnthropicModelClient({
    baseUrl: "https://example.test",
    model: "claude-test",
  });

  const response = await client.complete([{ role: "user", content: "hi" }], [], {});
  assert.equal(response.text, "ok");
  assert.equal(captured.headers.get("authorization"), null);
});

test("取消请求转换为 AbortError", async () => {
  const controller = new AbortController();
  globalThis.fetch = async (_url, init) => {
    const stream = new ReadableStream({
      start(streamController) {
        init.signal.addEventListener("abort", () => {
          streamController.error(new DOMException("Aborted", "AbortError"));
        });
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const client = new AnthropicModelClient({
    baseUrl: "https://example.test",
    apiKey: "sk-ant-test",
    model: "claude-test",
  });

  const promise = client.complete([{ role: "user", content: "hi" }], [], {
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(promise, (error) => error.name === "AbortError");
});
