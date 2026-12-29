import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveMaxOutputTokens } from "../src/session/runtime/context-budget.ts";

test("resolveMaxOutputTokens 读取模型参数覆盖值并忽略非法值", () => {
  const base = {
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "m",
    searchProvider: "off",
    supportsVision: false,
    contextWindow: 128000,
  };
  assert.equal(resolveMaxOutputTokens(base), undefined);
  assert.equal(resolveMaxOutputTokens({ ...base, params: { maxOutputTokens: 16384 } }), 16384);
  assert.equal(resolveMaxOutputTokens({ ...base, params: { maxOutputTokens: "8192" } }), 8192);
  assert.equal(resolveMaxOutputTokens({ ...base, params: { maxOutputTokens: 0 } }), undefined);
  assert.equal(resolveMaxOutputTokens({ ...base, params: { maxOutputTokens: "abc" } }), undefined);
});
