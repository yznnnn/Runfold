import type { ProviderBalance } from "@native-agent/agent-core/types";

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
    return amount ? { amount, currency: "USD" } : null;
  },
};

const PROVIDER_PROBES: Record<string, BalanceProbe> = {
  "api.deepseek.com": DEEPSEEK_PROBE,
  "api.moonshot.cn": MOONSHOT_PROBE,
  "api.moonshot.ai": MOONSHOT_PROBE,
  "openrouter.ai": OPENROUTER_PROBE,
};

/**
 * 尽力查询模型服务商账户余额。仅对已知提供余额查询接口的服务商生效，
 * 不支持或查询失败时返回 null，调用方据此隐藏余额展示。
 */
export async function fetchProviderBalance(
  config: { provider: string; baseUrl: string },
  apiKey: string | undefined,
): Promise<ProviderBalance | null> {
  if (config.provider !== "openai" || !apiKey) {
    return null;
  }
  let host: string;
  try {
    host = new URL(config.baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const probe = PROVIDER_PROBES[host];
  if (!probe) {
    return null;
  }
  const response = await fetch(probe.resolveUrl(config.baseUrl), {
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
