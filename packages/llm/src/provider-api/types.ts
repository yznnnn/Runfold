export type ProviderApiErrorCode =
  | "unsupported"
  | "missing_api_key"
  | "http"
  | "network"
  | "invalid_response"
  | "api_error";

export class ProviderApiError extends Error {
  readonly code: ProviderApiErrorCode;
  readonly status?: number;

  constructor(message: string, code: ProviderApiErrorCode, status?: number) {
    super(message);
    this.name = "ProviderApiError";
    this.code = code;
    this.status = status;
  }
}

export interface ProviderApiOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 可选：自定义 fetch 实现（如经代理转发），缺省使用全局 fetch */
  fetchImpl?: typeof fetch;
}

export interface ProviderApiConfig {
  provider: string;
  baseUrl: string;
}

export type QuotaWindowId = "5h" | "weekly";

export type QuotaWindowStatus = "normal" | "exhausted" | "unlimited" | "unknown";

export interface QuotaWindow {
  window: QuotaWindowId;
  usedPercent: number;
  totalPercent: number;
  remainingPercent: number;
  status: QuotaWindowStatus;
  /** 窗口重置时间（毫秒级 Unix 时间戳） */
  resetAt?: number;
  windowSeconds: number;
}

export interface QuotaSnapshot {
  source: string;
  modelName?: string;
  windows: QuotaWindow[];
}
