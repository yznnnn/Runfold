import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleModelClient } from "../src/llm/providers/openai.ts";
import { MockModelClient } from "../src/llm/providers/mock.ts";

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
      // 故意按固定字节切块，覆盖跨 chunk 的半行缓冲
      for (let i = 0; i < bytes.length; i += 17) {
        controller.enqueue(bytes.slice(i, i + 17));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
}

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("请求映射：消息、工具与多模态图片转换为 Chat Completions 格式", async () => {
  let captured;
  const abortController = new AbortController();
  globalThis.fetch = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return sseResponse([
      { choices: [{ delta: { content: "好" } }] },
      "[DONE]",
    ]);
  };
  const client = new OpenAICompatibleModelClient({
    baseUrl: "https://example.test/v1/",
    apiKey: "sk-test",
    model: "test-model",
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

  await client.complete(messages, tools, { signal: abortController.signal });

  assert.equal(captured.url, "https://example.test/v1/chat/completions");
  assert.equal(captured.init.headers.Authorization, "Bearer sk-test");
  assert.equal(captured.init.signal, abortController.signal);
  assert.equal(captured.body.model, "test-model");
  assert.equal(captured.body.stream, true);
  assert.equal(captured.body.tools[0].function.name, "read_file");
  assert.equal(captured.body.tools[0].function.parameters.type, "object");

  assert.deepEqual(captured.body.messages[1].content, [
    { type: "text", text: "[图片 1]" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    { type: "text", text: "看图" },
  ]);
  const assistant = captured.body.messages[2];
  assert.equal(assistant.reasoning_content, "思考");
  assert.equal(assistant.content, null);
  assert.deepEqual(assistant.tool_calls, [
    {
      id: "c1",
      type: "function",
      function: { name: "read_file", arguments: '{"path":"a.ts"}' },
    },
  ]);
  assert.deepEqual(captured.body.messages[3], {
    role: "tool",
    tool_call_id: "c1",
    content: '{"ok":true}',
  });
});

test("SSE 流式响应：增量回调、跨 chunk 工具调用拼装与用量归一化", async () => {
  globalThis.fetch = async () =>
    sseResponse(
      [
        { choices: [{ delta: { reasoning_content: "先想" } }] },
        { choices: [{ delta: { content: "你好" } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_1", function: { name: "read_", arguments: '{"pa' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { name: "file", arguments: 'th":"a.js"}' } }],
              },
            },
          ],
        },
        {
          choices: [{ delta: {} }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            prompt_tokens_details: { cached_tokens: 4 },
            completion_tokens_details: { reasoning_tokens: 2 },
          },
        },
        "[DONE]",
      ],
      { chunked: true },
    );

  const client = new OpenAICompatibleModelClient({
    baseUrl: "https://example.test/v1",
    model: "test-model",
  });
  const textDeltas = [];
  const reasoningDeltas = [];
  const response = await client.complete([{ role: "user", content: "hi" }], [], {
    onTextDelta: (delta) => textDeltas.push(delta),
    onReasoningDelta: (delta) => reasoningDeltas.push(delta),
  });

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

test("非流式响应降级：缺省 id 与非法参数有兜底", async () => {
  globalThis.fetch = async () =>
    jsonResponse({
      choices: [
        {
          message: {
            content: "直接回答",
            reasoning_content: "推理",
            tool_calls: [
              {
                id: "c9",
                function: { name: "run_command", arguments: '{"command":"echo ok"}' },
              },
              { function: { name: "noop", arguments: "not-json" } },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    });

  const client = new OpenAICompatibleModelClient({
    baseUrl: "https://example.test/v1",
    model: "test-model",
  });
  const deltas = [];
  const response = await client.complete([{ role: "user", content: "hi" }], [], {
    onTextDelta: (delta) => deltas.push(delta),
    onReasoningDelta: (delta) => deltas.push(delta),
  });

  assert.deepEqual(deltas, ["推理", "直接回答"]);
  assert.equal(response.text, "直接回答");
  assert.equal(response.reasoning, "推理");
  assert.deepEqual(response.toolCalls, [
    { id: "c9", name: "run_command", arguments: { command: "echo ok" } },
    { id: "call_1", name: "noop", arguments: {} },
  ]);
  assert.deepEqual(response.usage, { promptTokens: 3, completionTokens: 2 });
});

test("HTTP 错误转换为带状态码的异常", async () => {
  globalThis.fetch = async () =>
    new Response("invalid api key", { status: 401, statusText: "Unauthorized" });
  const client = new OpenAICompatibleModelClient({
    baseUrl: "https://example.test/v1",
    model: "test-model",
  });

  await assert.rejects(
    () => client.complete([{ role: "user", content: "hi" }], [], {}),
    /模型请求失败（HTTP 401）：invalid api key/,
  );
});

test("Mock 适配器按剧本返回首个工具调用并流式输出文本", async () => {
  const client = new MockModelClient();
  const deltas = [];
  const response = await client.complete([{ role: "user", content: "演示一下" }], [], {
    onTextDelta: (delta) => deltas.push(delta),
  });

  assert.equal(deltas.length > 1, true);
  assert.equal(deltas.join(""), response.text);
  assert.equal(response.toolCalls[0].name, "ask_user");
});
