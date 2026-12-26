import type { QuotaSnapshot } from "@native-agent/llm";
import type { ProviderBalance } from "@native-agent/protocol";

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: "¥",
  RMB: "¥",
  USD: "$",
  EUR: "€",
  JPY: "¥",
  HKD: "HK$",
};

/** 余额探测结果格式化为来源卡片摘要，例如「余额 ¥12.34」「余额 $5.60（不可用）」 */
export function formatSourceBalance(balance: ProviderBalance): string {
  const code = balance.currency?.trim().toUpperCase();
  const symbol = code ? CURRENCY_SYMBOLS[code] : undefined;
  const amount = symbol
    ? `${symbol}${balance.amount}`
    : code
      ? `${code} ${balance.amount}`
      : balance.amount;
  return `余额 ${amount}${balance.available === false ? "（不可用）" : ""}`;
}

/** 订阅额度快照格式化为来源卡片摘要，例如「剩余 5h 78% · 周 91%」 */
export function formatQuotaSnapshot(snapshot: QuotaSnapshot): string | undefined {
  const parts = snapshot.windows.map((window) => {
    const label = window.window === "5h" ? "5h" : window.window === "weekly" ? "周" : window.window;
    if (window.status === "unlimited") {
      return `${label} 无限`;
    }
    if (window.status === "exhausted") {
      return `${label} 0%`;
    }
    return `${label} ${Math.round(window.remainingPercent)}%`;
  });
  return parts.length > 0 ? `剩余 ${parts.join(" · ")}` : undefined;
}
