import type { AgentConfig } from "@native-agent/agent-core";

/**
 * 解析当前配置下实际生效的最大输出 tokens 预留：优先取模型参数覆盖值
 * （params.maxOutputTokens），未配置或非法时返回 undefined，由内核使用默认预留
 * （实际预算仍受上下文窗口 25% 上限约束）。
 */
export function resolveMaxOutputTokens(config: AgentConfig): number | undefined {
  const raw = config.params?.maxOutputTokens;
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim()
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}
