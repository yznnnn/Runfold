import { estimateImageTokens } from "@native-agent/agent-core/image";
import type {
  ImageAttachment,
  ProviderBalance,
  PublicConfig,
} from "@native-agent/agent-core/types";

export function imageMetaTitle(image: ImageAttachment, index: number): string {
  const label = image.name ?? `图片 ${index + 1}`;
  if (image.width && image.height) {
    return `${label} · ${image.width}×${image.height} · 约 ${estimateImageTokens(image.width, image.height).toLocaleString("en-US")} tokens`;
  }
  return label;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.max(0, Math.round(ms))} ms`;
  }
  if (ms < 60000) {
    return `${(ms / 1000).toFixed(1)} s`;
  }
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

export function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number, length = 2): string => String(value).padStart(length, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

export function formatSessionTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "";
  }
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

export function configModelLabel(config: PublicConfig | null): string {
  if (!config) {
    return "";
  }
  return config.provider === "mock" ? "Mock 模型" : config.model || "(未设置模型)";
}

const CURRENCY_SYMBOLS: Record<string, string> = { CNY: "¥", USD: "$" };

export function formatBalance(balance: ProviderBalance): string {
  const symbol = balance.currency
    ? (CURRENCY_SYMBOLS[balance.currency] ?? `${balance.currency} `)
    : "";
  return `${symbol}${balance.amount}`;
}

export function truncateText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n...(已截断)` : text;
}

export function formatTokenCount(value: number): string {
  return value.toLocaleString("en-US");
}
