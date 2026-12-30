import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { formatQuotaSnapshot, formatSourceBalance } from "../src/source-quota.ts";
import { fetchProviderBalance } from "../src/balance.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("formatSourceBalance 按币种符号格式化余额与不可用状态", () => {
  assert.equal(
    formatSourceBalance({ amount: "12.34", currency: "CNY", available: true }),
    "余额 ¥12.34",
  );
  assert.equal(formatSourceBalance({ amount: "5.60", currency: "USD" }), "余额 $5.60");
  assert.equal(formatSourceBalance({ amount: "3.00", currency: "GBP" }), "余额 GBP 3.00");
  assert.equal(formatSourceBalance({ amount: "0.00", currency: "CNY", available: false }), "余额 ¥0.00（不可用）");
  assert.equal(formatSourceBalance({ amount: "9.90" }), "余额 9.90");
});

test("OpenRouter credits 探测：缺省 USD，兼容可选 currency 字段", async () => {
  let captured;
  const respond = (payload) => {
    globalThis.fetch = async (url, init) => {
      captured = { url: String(url), headers: new Headers(init.headers) };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  };

  respond({ data: { total_credits: 20, total_usage: 7.5 } });
  const defaults = await fetchProviderBalance(
    { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
    "sk-or",
  );
  assert.equal(captured.url, "https://openrouter.ai/api/v1/credits");
  assert.equal(captured.headers.get("authorization"), "Bearer sk-or");
  assert.equal(defaults.amount, "12.50");
  assert.equal(defaults.currency, "USD");
  assert.equal(formatSourceBalance(defaults), "余额 $12.50");

  respond({ data: { total_credits: 100, total_usage: 87.66, currency: "积分" } });
  const custom = await fetchProviderBalance(
    { provider: "openrouter", baseUrl: "http://127.0.0.1:8791/api/v1" },
    "tsk-test",
  );
  assert.equal(custom.amount, "12.34");
  assert.equal(custom.currency, "积分");
  assert.equal(formatSourceBalance(custom), "余额 积分 12.34");
});

test("formatQuotaSnapshot 格式化订阅额度窗口与状态", () => {
  const windows = (items) =>
    items.map((item) => ({
      window: item.window,
      usedPercent: 100 - item.remaining,
      totalPercent: 100,
      remainingPercent: item.remaining,
      status: item.status ?? "normal",
      windowSeconds: 3600,
    }));
  assert.equal(
    formatQuotaSnapshot({
      source: "MiniMax M Plan",
      windows: windows([
        { window: "5h", remaining: 78.4 },
        { window: "weekly", remaining: 91.6 },
      ]),
    }),
    "剩余 5h 78% · 周 92%",
  );
  assert.equal(
    formatQuotaSnapshot({
      source: "MiniMax M Plan",
      windows: windows([
        { window: "5h", remaining: 0, status: "exhausted" },
        { window: "weekly", remaining: 100, status: "unlimited" },
      ]),
    }),
    "剩余 5h 0% · 周 无限",
  );
  assert.equal(formatQuotaSnapshot({ source: "empty", windows: [] }), undefined);
});
