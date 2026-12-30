import type { ProviderBalance } from "@runfold/protocol";
import { resolveProviderPreset, type BalanceProviderId } from "@runfold/llm";

const BALANCE_TIMEOUT_MS = 6000;

interface BalanceProbe {
  source: string;
  resolveUrl: (baseUrl: string) => string;
  parse: (payload: unknown) => ProviderBalance | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function formatAmount(value: unknown): string | null {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num.toFixed(2) : null;
}

const DEEPSEEK_PROBE: BalanceProbe = {
  source: "DeepSeek",
  resolveUrl: (baseUrl) => `${new URL(baseUrl).origin}/user/balance`,
  parse: (payload) => {
    const root = asRecord(payload);
    const infos = Array.isArray(root.balance_infos) ? root.balance_infos : [];
    if (infos.length === 0) {
      return null;
    }
    const info = asRecord(infos.find((item) => asRecord(item).currency === "CNY") ?? infos[0]);
    const amount = formatAmount(info.total_balance);
    if (!amount) {
      return null;
    }
    return {
      amount,
      currency: typeof info.currency === "string" ? info.currency : undefined,
      available: root.is_available !== false,
    };
  },
};

const MOONSHOT_PROBE: BalanceProbe = {
  source: "Moonshot",
  resolveUrl: (baseUrl) => `${baseUrl.replace(/\/+$/, "")}/users/me/balance`,
  parse: (payload) => {
    const data = asRecord(asRecord(payload).data);
    const amount = formatAmount(data.available_balance);
    return amount ? { amount, currency: "CNY" } : null;
  },
};

const OPENROUTER_PROBE: BalanceProbe = {
  source: "OpenRouter",
  resolveUrl: (baseUrl) => `${new URL(baseUrl).origin}/api/v1/credits`,
  parse: (payload) => {
    const data = asRecord(asRecord(payload).data);
    const credits = Number(data.total_credits);
    if (!Number.isFinite(credits)) {
      return null;
    }
    const usage = Number(data.total_usage);
    const amount = formatAmount(credits - (Number.isFinite(usage) ? usage : 0));
    const currency =
      typeof data.currency === "string" && data.currency.trim() ? data.currency.trim() : "USD";
    return amount ? { amount, currency } : null;
  },
};

const BALANCE_PROBES: Record<BalanceProviderId, BalanceProbe> = {
  deepseek: DEEPSEEK_PROBE,
  moonshot: MOONSHOT_PROBE,
  openrouter: OPENROUTER_PROBE,
};

/** 通用 OpenAI 兼容预设下的域名兜底，兼容用户手填的其他厂商地址 */
const HOST_BALANCE_FALLBACK: Record<string, BalanceProviderId> = {
  "api.deepseek.com": "deepseek",
  "api.moonshot.cn": "moonshot",
  "api.moonshot.ai": "moonshot",
  "openrouter.ai": "openrouter",
};

function resolveBalanceProvider(provider: string, baseUrl: string): BalanceProviderId | undefined {
  const preset = resolveProviderPreset(provider);
  if (preset.balance) {
    return preset.balance;
  }
  if (preset.id !== "openai") {
    return undefined;
  }
  try {
    return HOST_BALANCE_FALLBACK[new URL(baseUrl).hostname.toLowerCase()];
  } catch {
    return undefined;
  }
}

/**
 * 尽力查询模型服务商账户余额。优先按预设声明的余额探测实现分发，
 * 不支持或查询失败时返回 null，调用方据此隐藏余额展示。
 */
export async function fetchProviderBalance(
  config: { provider: string; baseUrl: string },
  apiKey: string | undefined,
  fetchImpl?: typeof fetch,
): Promise<ProviderBalance | null> {
  if (!apiKey) {
    return null;
  }
  const balanceId = resolveBalanceProvider(config.provider, config.baseUrl);
  if (!balanceId) {
    return null;
  }
  const probe = BALANCE_PROBES[balanceId];
  const doFetch = fetchImpl ?? fetch;
  const response = await doFetch(probe.resolveUrl(config.baseUrl), {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
  });
  if (!response.ok) {
    return null;
  }
  const payload = (await response.json().catch(() => null)) as unknown;
  const balance = probe.parse(payload);
  return balance ? { ...balance, source: probe.source } : null;
}
