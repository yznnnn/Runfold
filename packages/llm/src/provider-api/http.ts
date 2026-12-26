import { ProviderApiError, type ProviderApiOptions } from "./types.ts";

export const DEFAULT_PROVIDER_API_TIMEOUT_MS = 10_000;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function trimBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

export async function requestProviderJson(
  url: string,
  apiKey: string,
  options?: ProviderApiOptions,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_PROVIDER_API_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ProviderApiError(`请求模型服务失败：${message}`, "network");
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new ProviderApiError(
      `模型服务请求失败（HTTP ${response.status}）：${text.slice(0, 500) || response.statusText}`,
      "http",
      response.status,
    );
  }
  try {
    return await response.json();
  } catch {
    throw new ProviderApiError("模型服务返回了无法解析的 JSON", "invalid_response");
  }
}
