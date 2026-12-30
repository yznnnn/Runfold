import type { ChatMessage } from "./messages.ts";

const URL_PATTERN = /https?:\/\/[^\s"'<>()[\]{}，。；、！？]+/gi;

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

/** 收集用户消息与工具结果中出现过的 URL，用于限制 web_fetch 只能抓取对话上下文中的地址 */
export function collectKnownHttpUrls(messages: readonly ChatMessage[]): string[] {
  const urls = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "tool") {
      continue;
    }
    const matches = message.content.match(URL_PATTERN);
    if (!matches) {
      continue;
    }
    for (const match of matches) {
      const normalized = normalizeHttpUrl(match.replace(/[.,;:!?]+$/g, ""));
      if (normalized) {
        urls.add(normalized);
      }
    }
  }
  return [...urls];
}
