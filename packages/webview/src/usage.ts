import type { TokenUsage } from "@native-agent/agent-core/types";
import { formatTokenCount } from "./format.ts";
import type { UiAssistantStep, UiMessage } from "./state/types.ts";

export interface UsageBreakdown {
  total: number;
  input: number;
  cachedHit: number;
  cachedMiss: number;
  output: number;
  reasoning: number;
  /** 正文与工具调用参数由剩余输出按字符权重估算拆分，API 不直接提供 */
  text: number;
  toolArgs: number;
  splitEstimated: boolean;
}

export interface UsageBreakdownLines {
  total: string;
  input: string;
  inputTip: string;
  output: string;
  outputTip: string;
}

const CJK_PATTERN = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u;

/** 粗略估算文本 token 权重，仅用于在正文与工具参数之间按比例分配剩余输出 token */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) {
      cjk += 1;
    } else if (!/\s/.test(ch)) {
      other += 1;
    }
  }
  return cjk + other / 4;
}

export function emptyUsageBreakdown(): UsageBreakdown {
  return {
    total: 0,
    input: 0,
    cachedHit: 0,
    cachedMiss: 0,
    output: 0,
    reasoning: 0,
    text: 0,
    toolArgs: 0,
    splitEstimated: false,
  };
}

export function hasUsage(usage: TokenUsage | undefined): usage is TokenUsage {
  return !!usage && (usage.promptTokens > 0 || usage.completionTokens > 0);
}

/** 把一个或多个 Step 的 usage 累加到 breakdown，返回是否包含有效用量 */
export function accumulateUsageBreakdown(
  acc: UsageBreakdown,
  steps: UiAssistantStep[],
): boolean {
  let any = false;
  for (const step of steps) {
    const usage = step.usage;
    if (!hasUsage(usage)) {
      continue;
    }
    any = true;
    const input = Math.max(0, usage.promptTokens);
    const hit = Math.min(Math.max(0, usage.cachedTokens ?? 0), input);
    const output = Math.max(0, usage.completionTokens);
    const reasoning = Math.min(Math.max(0, usage.reasoningTokens ?? 0), output);
    const rest = output - reasoning;
    acc.input += input;
    acc.cachedHit += hit;
    acc.cachedMiss += input - hit;
    acc.output += output;
    acc.reasoning += reasoning;
    acc.total += input + output;
    if (rest <= 0) {
      continue;
    }
    const textWeight = estimateTextTokens(step.content);
    const argsWeight = step.toolCalls.reduce(
      (sum, tool) => sum + estimateTextTokens(tool.argsText),
      0,
    );
    if (textWeight > 0 && argsWeight > 0) {
      acc.splitEstimated = true;
      const textTokens = Math.round((rest * textWeight) / (textWeight + argsWeight));
      acc.text += textTokens;
      acc.toolArgs += rest - textTokens;
    } else if (argsWeight > 0) {
      acc.toolArgs += rest;
    } else {
      acc.text += rest;
    }
  }
  return any;
}

export function formatUsageBreakdown(breakdown: UsageBreakdown): UsageBreakdownLines {
  const approx = breakdown.splitEstimated ? "≈" : "";
  const hitRate =
    breakdown.input > 0
      ? `${((breakdown.cachedHit / breakdown.input) * 100).toFixed(1)}%`
      : "—";
  return {
    total: `总：${formatTokenCount(breakdown.total)}`,
    input: `输入：${formatTokenCount(breakdown.input)}`,
    inputTip: `缓存命中率 ${hitRate} · 命中 ${formatTokenCount(breakdown.cachedHit)} · 未命中 ${formatTokenCount(breakdown.cachedMiss)}`,
    output: `输出：${formatTokenCount(breakdown.output)}`,
    outputTip: `思考 ${formatTokenCount(breakdown.reasoning)} · 正文 ${approx}${formatTokenCount(breakdown.text)} · 工具调用参数 ${approx}${formatTokenCount(breakdown.toolArgs)}`,
  };
}

export function formatTokenSpeed(speed: number): string {
  if (!Number.isFinite(speed) || speed <= 0) {
    return "";
  }
  const rounded = speed >= 100 ? Math.round(speed) : Math.round(speed * 10) / 10;
  return `${rounded.toLocaleString("en-US")} tok/s`;
}

export interface SessionUsageSummary {
  turns: number;
  breakdown?: UsageBreakdown;
  speed?: number;
}

export function summarizeSessionUsage(messages: UiMessage[]): SessionUsageSummary {
  let turns = 0;
  const breakdown = emptyUsageBreakdown();
  let hasAnyUsage = false;
  let outputTokens = 0;
  let generationMs = 0;
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const step of message.steps) {
      if (!step.usage || step.generationMs === undefined || step.generationMs <= 0) {
        continue;
      }
      const stepOutputTokens =
        step.usage.completionTokens || step.usage.reasoningTokens || 0;
      if (stepOutputTokens > 0) {
        outputTokens += stepOutputTokens;
        generationMs += step.generationMs;
      }
    }
    if (accumulateUsageBreakdown(breakdown, message.steps)) {
      turns += 1;
      hasAnyUsage = true;
    }
  }
  const speed =
    generationMs > 0 && outputTokens > 0 ? outputTokens / (generationMs / 1000) : undefined;
  return {
    turns,
    ...(hasAnyUsage ? { breakdown } : {}),
    ...(speed !== undefined ? { speed } : {}),
  };
}
