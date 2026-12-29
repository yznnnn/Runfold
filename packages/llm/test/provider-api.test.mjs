import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ProviderApiError, fetchProviderModels, fetchProviderQuota } from "../src/index.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("DeepSeek 模型列表：完整能力映射与 Anthropic 端点兼容", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: new Headers(init.headers) };
    return jsonResponse({
      object: "list",
      data: [
        {
          id: "deepseek-flash",
          object: "model",
          owned_by: "deepseek",
          name: "DeepSeek-V4.1-Flash",
          context_window: 1048576,
          max_output_tokens: 393216,
          input_modalities: ["text", "image"],
          output_modalities: ["text"],
          effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
        },
        {
          id: "deepseek-v4-pro",
          object: "model",
          owned_by: "deepseek",
          name: "DeepSeek-V4-Pro",
          context_window: 1048576,
          max_output_tokens: 393216,
          input_modalities: ["text"],
          output_modalities: ["text"],
          effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
        },
        {
          id: "deepseek-new",
          context_window: 200000,
          input_modalities: ["text"],
          effort: { supported_levels: [] },
        },
      ],
    });
  };

  const models = await fetchProviderModels(
    { provider: "deepseek-anthropic", baseUrl: "https://api.deepseek.com/anthropic" },
    "sk-test",
  );

  assert.equal(captured.url, "https://api.deepseek.com/models");
  assert.equal(captured.headers.get("authorization"), "Bearer sk-test");
  assert.equal(models.length, 3);

  const flash = models.find((model) => model.id === "deepseek-flash");
  assert.equal(flash.name, "DeepSeek-V4.1-Flash");
  assert.equal(flash.contextWindow, 1048576);
  assert.equal(flash.maxOutputTokens, 393216);
  assert.equal(flash.supportsVision, true);
  assert.equal(flash.supportsTools, true);
  assert.equal(flash.reasoning, true);
  assert.deepEqual(flash.reasoningEfforts, ["low", "high", "max"]);

  const pro = models.find((model) => model.id === "deepseek-v4-pro");
  assert.equal(pro.supportsVision, false);

  const unknown = models.find((model) => model.id === "deepseek-new");
  assert.equal(unknown.contextWindow, 200000);
  assert.equal(unknown.supportsVision, false);
  assert.equal(unknown.supportsTools, false);
  assert.equal(unknown.reasoning, false);
});

test("MiniMax 模型列表：仅 id 时与本地能力目录合并，未知模型保守降级", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: new Headers(init.headers) };
    return jsonResponse({
      object: "list",
      data: [
        { id: "MiniMax-M4", object: "model", created: 1, owned_by: "minimax" },
        { id: "MiniMax-M2", object: "model", created: 1, owned_by: "minimax" },
        { id: "MiniMax-M4", object: "model", created: 1, owned_by: "minimax" },
      ],
    });
  };

  const models = await fetchProviderModels(
    { provider: "minimax-anthropic", baseUrl: "https://api.minimax.cn/anthropic" },
    "sk-test",
  );

  assert.equal(captured.url, "https://api.minimax.cn/v1/models");
  assert.equal(captured.headers.get("authorization"), "Bearer sk-test");
  assert.equal(models.length, 2);

  const m4 = models.find((model) => model.id === "MiniMax-M4");
  assert.equal(m4.contextWindow, 1_000_000);
  assert.equal(m4.maxOutputTokens, 262_144);
  assert.equal(m4.supportsVision, true);
  assert.equal(m4.supportsTools, true);
  assert.equal(m4.reasoning, true);

  const legacy = models.find((model) => model.id === "MiniMax-M2");
  assert.equal(legacy.contextWindow, 1_000_000);
  assert.equal(legacy.supportsVision, false);
  assert.equal(legacy.supportsTools, false);
  assert.equal(legacy.reasoning, false);
});

test("SIWC 模型列表：解析全部模型与能力元数据（含 visibility=hide）", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: new Headers(init.headers) };
    return jsonResponse({
      models: [
        {
          slug: "gpt-6.2-sol",
          display_name: "GPT-6.2 Sol",
          visibility: "list",
          context_window: 500_000,
          input_modalities: ["text", "image"],
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
        },
        { slug: "gpt-6.2-sol", display_name: "重复项", visibility: "list" },
        {
          slug: "gpt-internal",
          display_name: "Internal",
          visibility: "hide",
          context_window: 272_000,
          input_modalities: ["text"],
        },
        { slug: "gpt-6.1-mini", visibility: "list" },
      ],
    });
  };

  const models = await fetchProviderModels(
    { provider: "openai-siwc", baseUrl: "https://api.openai.com/v1" },
    "oauth-token",
  );

  assert.equal(captured.url, "https://api.openai.com/v1/models");
  assert.equal(captured.headers.get("authorization"), "Bearer oauth-token");
  assert.deepEqual(
    models.map((model) => model.id),
    ["gpt-6.2-sol", "gpt-internal", "gpt-6.1-mini"],
  );
  const sol = models[0];
  assert.equal(sol.name, "GPT-6.2 Sol");
  assert.equal(sol.contextWindow, 500_000);
  assert.equal(sol.supportsVision, true);
  assert.equal(sol.supportsTools, true);
  assert.equal(sol.reasoning, true);
  assert.deepEqual(sol.reasoningEfforts, ["low", "high"]);
  const hidden = models[1];
  assert.equal(hidden.name, "Internal");
  assert.equal(hidden.contextWindow, 272_000);
  assert.equal(hidden.supportsVision, false);
  assert.equal(hidden.reasoning, false);
  assert.equal(models[2].name, undefined);
  assert.equal(models[2].contextWindow, 128_000);
});

test("OpenRouter 模型列表：解析上下文、输出、多模态与工具推理能力", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: new Headers(init.headers) };
    return jsonResponse({
      data: [
        {
          id: "trae/glm-5.3-flash",
          name: "GLM-5.3 Flash",
          context_length: 960_000,
          architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          top_provider: { context_length: 960_000, max_completion_tokens: 32_000 },
          supported_parameters: ["max_tokens", "temperature", "tools", "reasoning"],
        },
        {
          id: "trae/plain",
          context_length: 200_000,
          top_provider: { max_completion_tokens: 64_000 },
          supported_parameters: ["temperature"],
        },
        {
          id: "trae/minimal",
        },
        {
          id: "trae/plain",
          name: "重复项",
        },
      ],
    });
  };

  const models = await fetchProviderModels(
    { provider: "openrouter", baseUrl: "http://127.0.0.1:8791/api/v1" },
    "tsk-test",
  );

  assert.equal(captured.url, "http://127.0.0.1:8791/api/v1/models");
  assert.equal(captured.headers.get("authorization"), "Bearer tsk-test");
  assert.equal(models.length, 3);

  const flash = models[0];
  assert.equal(flash.id, "trae/glm-5.3-flash");
  assert.equal(flash.name, "GLM-5.3 Flash");
  assert.equal(flash.contextWindow, 960_000);
  assert.equal(flash.maxOutputTokens, 32_000);
  assert.equal(flash.supportsVision, true);
  assert.equal(flash.supportsTools, true);
  assert.equal(flash.reasoning, true);

  const plain = models[1];
  assert.equal(plain.name, undefined);
  assert.equal(plain.contextWindow, 200_000);
  assert.equal(plain.maxOutputTokens, 64_000);
  assert.equal(plain.supportsVision, false);
  assert.equal(plain.supportsTools, false);
  assert.equal(plain.reasoning, false);

  const minimal = models[2];
  assert.equal(minimal.contextWindow, 128_000);
  assert.equal(minimal.maxOutputTokens, undefined);
  assert.equal(minimal.supportsVision, false);
  assert.equal(minimal.supportsTools, false);
  assert.equal(minimal.reasoning, false);
});

test("模型列表错误：缺少 Key、未支持来源与 HTTP 错误", async () => {
  await assert.rejects(
    () => fetchProviderModels({ provider: "deepseek", baseUrl: "" }, undefined),
    (error) => error instanceof ProviderApiError && error.code === "missing_api_key",
  );
  await assert.rejects(
    () => fetchProviderModels({ provider: "openai", baseUrl: "https://api.openai.com/v1" }, "sk-test"),
    (error) => error instanceof ProviderApiError && error.code === "unsupported",
  );

  globalThis.fetch = async () => new Response("bad key", { status: 401, statusText: "Unauthorized" });
  await assert.rejects(
    () => fetchProviderModels({ provider: "minimax", baseUrl: "https://api.minimax.cn/v1" }, "sk-test"),
    (error) =>
      error instanceof ProviderApiError &&
      error.code === "http" &&
      error.status === 401 &&
      error.message.includes("HTTP 401") &&
      error.message.includes("bad key"),
  );
});

test("MiniMax M Plan 额度：解析 5h 与周窗口百分比快照", async () => {
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), headers: new Headers(init.headers) };
    return jsonResponse({
      base_resp: { status_code: 0, status_msg: "success" },
      model_remains: [
        {
          model_name: "general",
          current_interval_used_percent: "25%",
          current_interval_total_percent: "100%",
          current_interval_status: 1,
          end_time: 1767225600000,
          current_weekly_used_percent: "83%",
          current_weekly_total_percent: "100%",
          current_weekly_status: 2,
          weekly_end_time: 1767744000000,
        },
      ],
    });
  };

  const snapshot = await fetchProviderQuota(
    { provider: "minimax-anthropic", baseUrl: "https://api.minimax.cn/anthropic" },
    "sk-plan",
  );

  assert.equal(captured.url, "https://api.minimax.cn/backend/account/token_plan/remains_percent");
  assert.equal(captured.headers.get("authorization"), "Bearer sk-plan");
  assert.equal(snapshot.source, "MiniMax M Plan");
  assert.equal(snapshot.modelName, "general");
  assert.deepEqual(snapshot.windows, [
    {
      window: "5h",
      usedPercent: 25,
      totalPercent: 100,
      remainingPercent: 75,
      status: "normal",
      resetAt: 1767225600000,
      windowSeconds: 18_000,
    },
    {
      window: "weekly",
      usedPercent: 83,
      totalPercent: 100,
      remainingPercent: 17,
      status: "exhausted",
      resetAt: 1767744000000,
      windowSeconds: 604_800,
    },
  ]);
});

test("额度查询错误：未支持来源、缺少 Key 与业务错误码", async () => {
  await assert.rejects(
    () => fetchProviderQuota({ provider: "deepseek", baseUrl: "https://api.deepseek.com" }, "sk-test"),
    (error) => error instanceof ProviderApiError && error.code === "unsupported",
  );
  await assert.rejects(
    () => fetchProviderQuota({ provider: "minimax", baseUrl: "https://api.minimax.cn/v1" }, ""),
    (error) => error instanceof ProviderApiError && error.code === "missing_api_key",
  );

  globalThis.fetch = async () =>
    jsonResponse({
      base_resp: { status_code: 1016, status_msg: "invalid api key" },
      model_remains: [],
    });
  await assert.rejects(
    () => fetchProviderQuota({ provider: "minimax", baseUrl: "https://api.minimax.cn/v1" }, "sk-test"),
    (error) =>
      error instanceof ProviderApiError &&
      error.code === "api_error" &&
      error.message.includes("status_code=1016") &&
      error.message.includes("invalid api key"),
  );
});
