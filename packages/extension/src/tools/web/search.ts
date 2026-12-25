import type { SearchProviderId } from "@native-agent/agent-core/types";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  summary: string;
  date?: string;
  siteName?: string;
}

export interface WebFetchResult {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
}

export const MAX_FETCH_CONTENT_CHARS = 12000;
const MAX_SUMMARY_CHARS = 1200;
const DEFAULT_SEARCH_COUNT = 5;
const DEEPSEEK_API_BASE = "https://api.deepseek.com";

/**
 * 联网搜索与网页抓取的 Provider 抽象。
 * Agent 内核只依赖这个接口，后续接入 Tavily / Brave 时无需改动工具与循环。
 */
export interface SearchProvider {
  readonly id: string;
  search(
    query: string,
    options?: { count?: number; signal?: AbortSignal },
  ): Promise<WebSearchResultItem[]>;
  fetch(url: string, options?: { signal?: AbortSignal }): Promise<WebFetchResult>;
}

/** 规范化 http/https URL：去掉 hash 与末尾斜杠，非法地址返回 undefined */
export function normalizeHttpUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    if (!parsed.hostname) {
      return undefined;
    }
    parsed.hash = "";
    const href = parsed.href;
    return href.endsWith("/") ? href.slice(0, -1) : href;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function truncateText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function extractErrorMessage(rawBody: string): string {
  try {
    const parsed = asRecord(JSON.parse(rawBody));
    const error = asRecord(parsed.error);
    const message = asText(error.message);
    if (message) {
      return message;
    }
  } catch {
    // 非 JSON 错误体，直接返回原始文本
  }
  return rawBody.trim();
}

/** DeepSeek 自研搜索 API：/v1/tools/search 与 /v1/tools/fetch */
export class DeepSeekSearchProvider implements SearchProvider {
  readonly id = "deepseek";
  private readonly base: string;

  constructor(
    private readonly apiKey: string,
    baseUrl: string = DEEPSEEK_API_BASE,
  ) {
    const trimmed = baseUrl.replace(/\/+$/, "");
    this.base = trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
  }

  async search(
    query: string,
    options: { count?: number; signal?: AbortSignal } = {},
  ): Promise<WebSearchResultItem[]> {
    const requested = Math.floor(options.count ?? DEFAULT_SEARCH_COUNT);
    const count = Math.min(Math.max(requested, 1), 10);
    const payload = await this.post(
      "/v1/tools/search",
      { query, count, need_content: false },
      options.signal,
    );
    const rawResults = asRecord(payload).results;
    if (!Array.isArray(rawResults)) {
      return [];
    }
    return rawResults
      .map((raw) => {
        const item = asRecord(raw);
        const url = asText(item.url);
        const snippet = asText(item.snippet);
        const summary = asText(item.summary) || snippet;
        const date = asText(item.date);
        const siteName = asText(item.site_name);
        return {
          title: asText(item.title) || url,
          url,
          snippet,
          summary: truncateText(summary, MAX_SUMMARY_CHARS),
          ...(date ? { date } : {}),
          ...(siteName ? { siteName } : {}),
        };
      })
      .filter((item) => item.url.length > 0)
      .slice(0, count);
  }

  async fetch(url: string, options: { signal?: AbortSignal } = {}): Promise<WebFetchResult> {
    const payload = await this.post("/v1/tools/fetch", { url }, options.signal);
    const record = asRecord(payload);
    const content = asText(record.content);
    const truncated = content.length > MAX_FETCH_CONTENT_CHARS;
    return {
      url,
      title: asText(record.title),
      content: truncated ? content.slice(0, MAX_FETCH_CONTENT_CHARS) : content,
      truncated,
    };
  }

  private async post(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await fetch(`${this.base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const detail = extractErrorMessage(errorText) || response.statusText;
      throw new Error(
        `联网请求失败（HTTP ${response.status}）：${detail.slice(0, 300) || "未知错误"}`,
      );
    }
    return response.json();
  }
}

export function createSearchProvider(
  provider: SearchProviderId,
  apiKey?: string,
): SearchProvider | undefined {
  const key = apiKey?.trim();
  if (provider === "deepseek" && key) {
    return new DeepSeekSearchProvider(key);
  }
  return undefined;
}
