import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ResponsesModelClient } from "../src/adapters/responses.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function sseResponse(events, { chunked = false } = {}) {
  const body = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("");
  const headers = { "content-type": "text/event-stream" };
  if (!chunked) {
    return new Response(body, { status: 200, headers });
  }
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 19) {
        controller.enqueue(bytes.slice(i, i + 19));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
}

function completedEvent(usage) {
  return {
    type: "response.completed",
    response: {
      output: [],
      ...(usage ? { usage } : {}),
    },
  };
}

test("请求映射：instructions、Responses input items 与扁平 function 工具", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = {
      url: String(url),
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    };
    return sseResponse([
      { type: "response.output_text.delta", delta: "好" },
      completedEvent({ input_tokens: 3, output_tokens: 1, total_tokens: 4 }),
    ]);
  };
  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1/",
    apiKey: "sk-test",
    model: "gpt-test",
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
      content: "先看看",
      toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "a.ts" } }],
    },
    { role: "tool", toolCallId: "c1", toolName: "read_file", content: '{"ok":true}' },
  ];
  const tools = [
    {
      name: "read_file",
      description: "读文件",
      parameters: { type: "object", properties: {} },
    },
  ];

  await client.complete(messages, tools, {});

  assert.equal(captured.url, "https://example.test/v1/responses");
  assert.equal(captured.headers.get("authorization"), "Bearer sk-test");
  assert.equal(captured.body.model, "gpt-test");
  assert.equal(captured.body.stream, true);
  assert.equal(captured.body.store, false);
  assert.equal(captured.body.instructions, "sys");
  assert.equal(captured.body.temperature, undefined);
  assert.equal(captured.body.max_output_tokens, undefined);
  assert.equal(captured.body.messages, undefined);
  assert.deepEqual(captured.body.tools, [
    {
      type: "function",
      name: "read_file",
      description: "读文件",
      parameters: { type: "object", properties: {} },
    },
  ]);
  assert.equal(captured.body.tool_choice, "auto");
  assert.deepEqual(captured.body.input, [
    {
      role: "user",
      content: [
        { type: "input_text", text: "[图片 1]" },
        { type: "input_image", image_url: "data:image/png;base64,AAA" },
        { type: "input_text", text: "看图" },
      ],
    },
    { role: "assistant", content: "先看看" },
    {
      type: "function_call",
      call_id: "c1",
      name: "read_file",
      arguments: '{"path":"a.ts"}',
    },
    { type: "function_call_output", call_id: "c1", output: '{"ok":true}' },
  ]);
});

test("SSE 流式响应：文本/推理增量、工具调用拼装与用量归一化", async () => {
  globalThis.fetch = async () =>
    sseResponse(
      [
        { type: "response.reasoning_summary_text.delta", delta: "先想" },
        { type: "response.output_text.delta", delta: "你好" },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" },
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: "fc_1",
          output_index: 1,
          delta: '{"pa',
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: "fc_1",
          output_index: 1,
          delta: 'th":"a.js"}',
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "read_file",
            arguments: '{"path":"a.js"}',
          },
        },
        completedEvent({
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 2 },
        }),
      ],
      { chunked: true },
    );

  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1",
    apiKey: "sk-test",
    model: "gpt-test",
  });
  const textDeltas = [];
  const reasoningDeltas = [];
  const response = await client.complete(
    [{ role: "user", content: "hi" }],
    [{ name: "read_file", description: "读文件", parameters: { type: "object", properties: {} } }],
    {
      onTextDelta: (delta) => textDeltas.push(delta),
      onReasoningDelta: (delta) => reasoningDeltas.push(delta),
    },
  );

  assert.equal(textDeltas.join(""), "你好");
  assert.equal(reasoningDeltas.join(""), "先想");
  assert.equal(response.text, "你好");
  assert.equal(response.reasoning, "先想");
  assert.deepEqual(response.toolCalls, [
    { id: "call_1", name: "read_file", arguments: { path: "a.js" } },
  ]);
  assert.deepEqual(response.usage, {
    promptTokens: 10,
    completionTokens: 5,
    reasoningTokens: 2,
    cachedTokens: 4,
    totalTokens: 15,
  });
});

test("completed 输出兜底：未收到增量事件时从 response.output 提取工具调用与文本", async () => {
  globalThis.fetch = async () =>
    sseResponse([
      {
        type: "response.completed",
        response: {
          output_text: "",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "兜底回答" }],
            },
            {
              type: "function_call",
              id: "fc_9",
              call_id: "call_9",
              name: "run_command",
              arguments: '{"command":"echo ok"}',
            },
          ],
          usage: { input_tokens: 2, output_tokens: 2 },
        },
      },
    ]);

  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1",
    model: "gpt-test",
    apiKey: "sk-test",
  });
  const deltas = [];
  const response = await client.complete([{ role: "user", content: "hi" }], [], {
    onTextDelta: (delta) => deltas.push(delta),
  });
  assert.equal(response.text, "兜底回答");
  assert.equal(deltas.join(""), "兜底回答");
  assert.deepEqual(response.toolCalls, [
    { id: "call_9", name: "run_command", arguments: { command: "echo ok" } },
  ]);
});

test("流中途 response.failed：映射 SIWC 错误码并保留原始 code", async () => {
  globalThis.fetch = async () =>
    sseResponse([
      { type: "response.output_text.delta", delta: "部分" },
      {
        type: "response.failed",
        response: {
          error: {
            code: "subscription_sharing_usage_limit_exceeded",
            message: "usage limit reached",
            param: null,
          },
        },
      },
    ]);
  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1",
    apiKey: "sk-test",
    model: "gpt-test",
  });

  await assert.rejects(
    () => client.complete([{ role: "user", content: "hi" }], [], {}),
    (error) =>
      error.message.includes("订阅额度已达上限") &&
      error.message.includes("subscription_sharing_usage_limit_exceeded"),
  );
});

test("流在 response.completed 之前中断视为失败", async () => {
  globalThis.fetch = async () =>
    sseResponse([{ type: "response.output_text.delta", delta: "半截" }]);
  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1",
    apiKey: "sk-test",
    model: "gpt-test",
  });

  await assert.rejects(
    () => client.complete([{ role: "user", content: "hi" }], [], {}),
    /response\.completed/,
  );
});

test("HTTP 错误结构化映射：SIWC 错误码转为可读提示", async () => {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: { code: "subscription_sharing_invalid_user", message: "invalid subscriber" },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1",
    apiKey: "sk-test",
    model: "gpt-test",
  });

  await assert.rejects(
    () => client.complete([{ role: "user", content: "hi" }], [], {}),
    (error) =>
      error.message.includes("模型请求失败（HTTP 401）") &&
      error.message.includes("重新登录") &&
      error.message.includes("subscription_sharing_invalid_user"),
  );
});

test("tokenProvider 优先于静态 apiKey，并在每次请求前动态获取", async () => {
  const seenAuth = [];
  let token = "token-a";
  globalThis.fetch = async (_url, init) => {
    seenAuth.push(new Headers(init.headers).get("authorization"));
    return sseResponse([
      { type: "response.output_text.delta", delta: "ok" },
      completedEvent({ input_tokens: 1, output_tokens: 1 }),
    ]);
  };
  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1",
    model: "gpt-test",
    apiKey: "sk-static",
    tokenProvider: async () => token,
  });

  await client.complete([{ role: "user", content: "hi" }], [], {});
  token = "token-b";
  await client.complete([{ role: "user", content: "hi" }], [], {});

  assert.deepEqual(seenAuth, ["Bearer token-a", "Bearer token-b"]);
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
  const client = new ResponsesModelClient({
    baseUrl: "https://example.test/v1",
    apiKey: "sk-test",
    model: "gpt-test",
  });

  const promise = client.complete([{ role: "user", content: "hi" }], [], {
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(promise, (error) => error.name === "AbortError");
});
