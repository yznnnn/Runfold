import {
  estimateImageTokens,
  type ImageAttachment,
  type ModelParams,
} from "@runfold/agent-core";
import type { PublicConfig } from "@runfold/protocol";

const PARAM_SUMMARY_LABELS: Record<string, string> = {
  reasoningEffort: "推理",
  temperature: "温度",
  topP: "Top P",
  maxOutputTokens: "输出",
  verbosity: "详略",
  serviceTier: "服务等级",
  thinkingBudgetTokens: "思考预算",
};

/** 模型配置参数摘要，例如「推理 high · 温度 1 · Top P 0.95 · 输出 131072」 */
export function formatParamSummary(params: ModelParams | undefined): string {
  if (!params) {
    return "";
  }
  return Object.entries(params)
    .filter(([key, value]) => {
      if (value === "" || value === undefined || value === null) {
        return false;
      }
      return !(key === "thinkingBudgetTokens" && Number(value) === 0);
    })
    .map(([key, value]) => `${PARAM_SUMMARY_LABELS[key] ?? key} ${value}`)
    .join(" · ");
}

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

export function truncateText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n...(已截断)` : text;
}

export function formatTokenCount(value: number): string {
  return value.toLocaleString("en-US");
}

/** 上下文窗口长度紧凑展示，例如 128000 → 128K、1048576 → 1M */
export function formatContextWindow(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) {
    return "";
  }
  if (tokens % 1_048_576 === 0) {
    return `${tokens / 1_048_576}M`;
  }
  if (tokens % 1_000_000 === 0) {
    return `${tokens / 1_000_000}M`;
  }
  if (tokens % 1000 === 0) {
    return `${tokens / 1000}K`;
  }
  return formatTokenCount(tokens);
}
