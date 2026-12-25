import { resolveProviderPreset } from "../catalog/index.ts";
import { asRecord, requestProviderJson, trimBaseUrl } from "./http.ts";
import {
  ProviderApiError,
  type ProviderApiConfig,
  type ProviderApiOptions,
  type QuotaSnapshot,
  type QuotaWindow,
  type QuotaWindowId,
  type QuotaWindowStatus,
} from "./types.ts";

function miniMaxQuotaUrl(baseUrl: string): string {
  // 额度接口与模型接口同源（/v1 或 /anthropic 之前的部分）
  const base = trimBaseUrl(baseUrl).replace(/\/anthropic$/, "").replace(/\/v1$/, "");
  return `${base}/backend/account/token_plan/remains_percent`;
}

function parsePercent(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const match = /-?\d+(?:\.\d+)?/.exec(value);
    if (match) {
      const parsed = Number(match[0]);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function parseWindowStatus(value: unknown): QuotaWindowStatus {
  if (value === 1) {
    return "normal";
  }
  if (value === 2) {
    return "exhausted";
  }
  if (value === 3) {
    return "unlimited";
  }
  return "unknown";
}

function parseResetAt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function buildWindow(
  record: Record<string, unknown>,
  options: {
    window: QuotaWindowId;
    windowSeconds: number;
    usedKey: string;
    totalKey: string;
    statusKey: string;
    resetKey: string;
  },
): QuotaWindow | undefined {
  const usedPercent = parsePercent(record[options.usedKey]);
  const totalPercent = parsePercent(record[options.totalKey]);
  const statusRaw = record[options.statusKey];
  const resetAt = parseResetAt(record[options.resetKey]);
  if (usedPercent === undefined && totalPercent === undefined && statusRaw === undefined) {
    return undefined;
  }
  const total = Math.max(0, totalPercent ?? 100);
  const used = Math.max(0, usedPercent ?? 0);
  return {
    window: options.window,
    usedPercent: used,
    totalPercent: total,
    remainingPercent: Math.max(0, total - used),
    status: parseWindowStatus(statusRaw),
    ...(resetAt !== undefined ? { resetAt } : {}),
    windowSeconds: options.windowSeconds,
  };
}

function normalizeMiniMaxQuota(payload: unknown): QuotaSnapshot {
  const root = asRecord(payload);
  const baseResp = asRecord(root.base_resp);
  const statusCode = typeof baseResp.status_code === "number" ? baseResp.status_code : 0;
  if (statusCode !== 0) {
    const statusMessage = typeof baseResp.status_msg === "string" ? baseResp.status_msg.trim() : "";
    throw new ProviderApiError(
      `MiniMax 额度查询失败（status_code=${statusCode}）${statusMessage ? `：${statusMessage}` : ""}`,
      "api_error",
    );
  }
  const remains = Array.isArray(root.model_remains) ? root.model_remains : [];
  if (remains.length === 0) {
    throw new ProviderApiError("MiniMax 额度响应格式异常：缺少 model_remains", "invalid_response");
  }
  const records = remains.map(asRecord);
  const record = records.find((item) => item.model_name === "general") ?? records[0];
  if (!record) {
    throw new ProviderApiError("MiniMax 额度响应格式异常：缺少可用额度记录", "invalid_response");
  }
  const windows: QuotaWindow[] = [];
  const intervalWindow = buildWindow(record, {
    window: "5h",
    windowSeconds: 5 * 60 * 60,
    usedKey: "current_interval_used_percent",
    totalKey: "current_interval_total_percent",
    statusKey: "current_interval_status",
    resetKey: "end_time",
  });
  if (intervalWindow) {
    windows.push(intervalWindow);
  }
  const weeklyWindow = buildWindow(record, {
    window: "weekly",
    windowSeconds: 7 * 24 * 60 * 60,
    usedKey: "current_weekly_used_percent",
    totalKey: "current_weekly_total_percent",
    statusKey: "current_weekly_status",
    resetKey: "weekly_end_time",
  });
  if (weeklyWindow) {
    windows.push(weeklyWindow);
  }
  if (windows.length === 0) {
    throw new ProviderApiError("MiniMax 额度响应格式异常：缺少窗口额度数据", "invalid_response");
  }
  const modelName =
    typeof record.model_name === "string" && record.model_name.trim()
      ? record.model_name.trim()
      : undefined;
  return {
    source: "MiniMax M Plan",
    ...(modelName ? { modelName } : {}),
    windows,
  };
}

/**
 * 按预设声明的 quota 获取上游额度快照。
 * 当前仅支持 MiniMax M Plan 订阅额度（5h / weekly 百分比窗口），
 * 不等同于按量付费钱包余额。
 */
export async function fetchProviderQuota(
  config: ProviderApiConfig,
  apiKey: string | undefined,
  options?: ProviderApiOptions,
): Promise<QuotaSnapshot> {
  const preset = resolveProviderPreset(config.provider);
  if (!preset.quota) {
    throw new ProviderApiError(`模型来源「${preset.label}」未提供额度查询接口`, "unsupported");
  }
  const key = apiKey?.trim();
  if (!key) {
    throw new ProviderApiError("缺少 API Key，无法查询额度", "missing_api_key");
  }
  const baseUrl = config.baseUrl.trim() || preset.defaultBaseUrl;
  if (preset.quota === "minimax-mplan") {
    const payload = await requestProviderJson(miniMaxQuotaUrl(baseUrl), key, options);
    return normalizeMiniMaxQuota(payload);
  }
  throw new ProviderApiError(`模型来源「${preset.label}」未提供额度查询接口`, "unsupported");
}
