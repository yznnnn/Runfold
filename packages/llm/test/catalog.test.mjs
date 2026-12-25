import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  AnthropicModelClient,
  DEFAULT_PROVIDER_ID,
  MockModelClient,
  OpenAICompatibleModelClient,
  ResponsesModelClient,
  createModelClient,
  findProviderPreset,
  listProviderPresets,
  resolveProviderPreset,
} from "../src/index.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function baseConfig(overrides = {}) {
  return {
    provider: "mock",
    baseUrl: "",
    model: "",
    searchProvider: "off",
    supportsVision: true,
    contextWindow: 128_000,
    ...overrides,
  };
}

test("预设表包含主流厂商且字段完整", () => {
  const presets = listProviderPresets();
  const ids = presets.map((preset) => preset.id);
  for (const id of [
    "mock",
    "openai",
    "openai-siwc",
    "anthropic",
    "deepseek",
    "deepseek-anthropic",
    "minimax",
    "minimax-anthropic",
  ]) {
    assert.equal(ids.includes(id), true, `缺少预设 ${id}`);
  }
  for (const preset of presets) {
    assert.equal(
      ["mock", "openai-chat", "openai-responses", "anthropic"].includes(preset.protocol),
      true,
    );
    assert.equal(preset.label.length > 0, true);
    if (preset.protocol !== "mock") {
      assert.equal(preset.defaultBaseUrl.startsWith("https://"), true);
      assert.equal(preset.defaultModel.length > 0, true);
      assert.equal(preset.defaultContextWindow >= 1024, true);
      for (const model of preset.models) {
        assert.equal(model.contextWindow > 0, true);
        assert.equal(typeof model.supportsVision, "boolean");
      }
    }
  }
  assert.equal(DEFAULT_PROVIDER_ID, "mock");
  assert.equal(resolveProviderPreset("does-not-exist").id, "mock");
  assert.equal(findProviderPreset(undefined), undefined);
  assert.equal(findProviderPreset("deepseek").label, "DeepSeek");
});

test("DeepSeek 与 MiniMax 预设：协议、默认值与兼容参数", () => {
  const deepseek = resolveProviderPreset("deepseek");
  assert.equal(deepseek.protocol, "openai-chat");
  assert.equal(deepseek.defaultBaseUrl, "https://api.deepseek.com");
  assert.equal(deepseek.defaultModel, "deepseek-flash");
  assert.equal(deepseek.balance, "deepseek");
  assert.equal(deepseek.modelsApi, "deepseek");
  assert.equal(resolveProviderPreset("deepseek-anthropic").protocol, "anthropic");
  assert.equal(
    resolveProviderPreset("deepseek-anthropic").defaultBaseUrl,
    "https://api.deepseek.com/anthropic",
  );
  assert.equal(deepseek.defaultSupportsVision, true);
  assert.equal(deepseek.compat.reasoningFields.includes("reasoning_content"), true);
  assert.equal(deepseek.compat.cacheHitFields.includes("prompt_cache_hit_tokens"), true);
  assert.equal(
    deepseek.models.some(
      (model) =>
        model.id === "deepseek-flash" &&
        model.contextWindow === 1_048_576 &&
        model.maxOutputTokens === 393_216,
    ),
    true,
  );

  const minimax = resolveProviderPreset("minimax");
  assert.equal(minimax.protocol, "openai-chat");
  assert.equal(minimax.defaultBaseUrl, "https://api.minimax.cn/v1");
  assert.equal(minimax.defaultModel, "MiniMax-M4");
  assert.equal(minimax.modelsApi, "minimax");
  assert.equal(minimax.quota, "minimax-mplan");
  assert.equal(resolveProviderPreset("minimax-anthropic").protocol, "anthropic");
  assert.equal(
    resolveProviderPreset("minimax-anthropic").defaultBaseUrl,
    "https://api.minimax.cn/anthropic",
  );
  assert.equal(
    minimax.models.some(
      (model) =>
        model.id === "MiniMax-M4" &&
        model.contextWindow === 1_000_000 &&
        model.maxOutputTokens === 262_144,
    ),
    true,
  );
});

test("ChatGPT 订阅（SIWC）预设：Responses 协议与动态模型列表", () => {
  const siwc = resolveProviderPreset("openai-siwc");
  assert.equal(siwc.protocol, "openai-responses");
  assert.equal(siwc.auth, "siwc");
  assert.equal(siwc.defaultBaseUrl, "https://api.openai.com/v1");
  assert.equal(siwc.modelsApi, "siwc");
  assert.equal(siwc.defaultSupportsVision, true);
  assert.equal(siwc.models.length, 0);
});

test("工厂按预设协议分发适配器", () => {
  assert.equal(createModelClient(baseConfig({ provider: "mock" })) instanceof MockModelClient, true);
  assert.equal(createModelClient(baseConfig({ provider: "unknown" })) instanceof MockModelClient, true);
  assert.equal(
    createModelClient(
      baseConfig({
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
      }),
    ) instanceof AnthropicModelClient,
    true,
  );
  assert.equal(
    createModelClient(baseConfig({ provider: "deepseek" })) instanceof OpenAICompatibleModelClient,
    true,
  );
  assert.equal(
    createModelClient(baseConfig({ provider: "minimax" })) instanceof OpenAICompatibleModelClient,
    true,
  );
  assert.equal(
    createModelClient(
      baseConfig({ provider: "openai-siwc", baseUrl: "", model: "" }),
      { tokenProvider: async () => "token-1" },
    ) instanceof ResponsesModelClient,
    true,
  );
});

test("工厂使用预设默认端点与模型", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), body: JSON.parse(init.body) };
    const body = `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`;
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const client = createModelClient(baseConfig({ provider: "deepseek" }), "sk-test");
  const response = await client.complete([{ role: "user", content: "hi" }], [], {});
  assert.equal(response.text, "ok");
  assert.equal(captured.url, "https://api.deepseek.com/chat/completions");
  assert.equal(captured.body.model, "deepseek-flash");
});
