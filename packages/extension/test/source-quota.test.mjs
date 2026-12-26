import { test } from "node:test";
import assert from "node:assert/strict";
import { formatQuotaSnapshot, formatSourceBalance } from "../src/source-quota.ts";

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
