import type { ModelParamKey, ModelParamValue, ModelParams } from "@native-agent/agent-core";
import type { ModelMetadata, ProtocolId } from "./types.ts";

export interface ModelParamOption {
  value: string;
  label: string;
}

export interface ModelParamField {
  key: ModelParamKey;
  label: string;
  kind: "select" | "number";
  options?: ModelParamOption[];
  min?: number;
  max?: number;
  step?: number;
  defaultValue?: ModelParamValue;
  hint?: string;
}

const EFFORT_LABELS: Record<string, string> = {
  none: "关闭（none）",
  low: "低（low）",
  medium: "中（medium）",
  high: "高（high）",
  xhigh: "极高（xhigh）",
  max: "最大（max）",
  ultra: "超强（ultra）",
  persistent: "持续（persistent）",
};

function effortOptions(levels: readonly string[]): ModelParamOption[] {
  return levels.map((value) => ({ value, label: EFFORT_LABELS[value] ?? value }));
}

function pickDefault(
  preferred: string | null | undefined,
  candidates: readonly string[],
  fallback: string,
): string {
  if (preferred && candidates.includes(preferred)) {
    return preferred;
  }
  return candidates.includes(fallback) ? fallback : (candidates[0] ?? fallback);
}

/**
 * 按协议能力与模型元数据生成该模型的可调参数定义。
 * 不同协议支持项不同（例如 SIWC Responses 不支持 temperature / max_tokens，
 * 而是 reasoning.effort / text.verbosity / service_tier），未列出的参数不会发送给上游。
 */
export function buildModelParamFields(
  providerId: string,
  protocol: ProtocolId,
  model: ModelMetadata,
): ModelParamField[] {
  const fields: ModelParamField[] = [];
  if (protocol === "mock") {
    return fields;
  }
  if (protocol === "openai-responses") {
    if (model.reasoningEfforts && model.reasoningEfforts.length > 0) {
      fields.push({
        key: "reasoningEffort",
        label: "推理强度",
        kind: "select",
        options: effortOptions(model.reasoningEfforts),
        defaultValue: pickDefault(model.defaultReasoningEffort, model.reasoningEfforts, "medium"),
        hint: "思考深度，越高越强但消耗更多订阅额度",
      });
    }
    if (model.verbosityLevels && model.verbosityLevels.length > 0) {
      const levels = model.verbosityLevels;
      fields.push({
        key: "verbosity",
        label: "回复详略",
        kind: "select",
        options: levels.map((value) => ({ value, label: value })),
        defaultValue: pickDefault(model.defaultVerbosity, levels, "low"),
        hint: "控制最终回答的篇幅与详尽程度",
      });
    }
    if (model.serviceTiers && model.serviceTiers.length > 0) {
      const tiers = model.serviceTiers;
      fields.push({
        key: "serviceTier",
        label: "服务等级",
        kind: "select",
        options: [
          { value: "", label: "标准（默认）" },
          ...tiers.map((tier) => ({
            value: tier.id,
            label: tier.name ? `${tier.name}（${tier.id}）` : tier.id,
          })),
        ],
        defaultValue:
          typeof model.defaultServiceTier === "string" &&
          tiers.some((tier) => tier.id === model.defaultServiceTier)
            ? model.defaultServiceTier
            : "",
        ...(tiers.some((tier) => tier.description)
          ? {
              hint: tiers
                .map((tier) => `${tier.name ?? tier.id}：${tier.description ?? ""}`)
                .join("；"),
            }
          : {}),
      });
    }
    return fields;
  }
  if (protocol === "openai-chat") {
    if (model.reasoningEfforts && model.reasoningEfforts.length > 0) {
      fields.push({
        key: "reasoningEffort",
        label: "推理强度",
        kind: "select",
        options: effortOptions(model.reasoningEfforts),
        defaultValue: pickDefault(model.defaultReasoningEffort, model.reasoningEfforts, "high"),
        hint: "思考深度，越高越强但消耗更多 token",
      });
    }
    fields.push({
      key: "temperature",
      label: "温度",
      kind: "number",
      min: 0,
      max: 2,
      step: 0.1,
      defaultValue: 1,
      hint: "越高越发散，官方默认 1.0",
    });
    const topPDefault = providerId === "minimax"
      ? /^MiniMax-M2(\.|$)/.test(model.id) ? 0.9 : 0.95
      : 1;
    fields.push({
      key: "topP",
      label: "Top P",
      kind: "number",
      min: 0,
      max: 1,
      step: 0.05,
      defaultValue: topPDefault,
    });
    const maxBound = Math.max(256, model.maxOutputTokens ?? model.contextWindow);
    const maxDefault = providerId === "minimax"
      ? Math.min(maxBound, 131_072)
      : providerId === "deepseek"
        ? Math.min(maxBound, 65_536)
        : Math.min(maxBound, 16_384);
    fields.push({
      key: "maxOutputTokens",
      label: "最大输出 tokens",
      kind: "number",
      min: 256,
      max: maxBound,
      step: 1024,
      defaultValue: maxDefault,
      hint: "单次回复（含思考内容）的最大 token 数",
    });
    return fields;
  }
  if (protocol === "anthropic") {
    const maxBound = Math.max(256, model.maxOutputTokens ?? 64_000);
    if (model.reasoning) {
      const efforts = ["low", "medium", "high", "xhigh", "max"];
      fields.push({
        key: "reasoningEffort",
        label: "推理强度",
        kind: "select",
        options: effortOptions(efforts),
        defaultValue: "high",
        hint: "对应 output_config.effort，越高分析越充分但更慢",
      });
    }
    fields.push({
      key: "maxOutputTokens",
      label: "最大输出 tokens",
      kind: "number",
      min: 256,
      max: maxBound,
      step: 1024,
      defaultValue: Math.min(8192, maxBound),
    });
  }
  return fields;
}

/** 按字段定义校验、落界并补全默认值，未知键直接丢弃 */
export function normalizeModelParams(
  fields: readonly ModelParamField[],
  raw: unknown,
): ModelParams {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const result: Record<string, ModelParamValue> = {};
  for (const field of fields) {
    const value = source[field.key];
    if (field.kind === "number") {
      const rawNumber =
        typeof value === "number"
          ? value
          : typeof value === "string" && value.trim()
            ? Number(value)
            : Number.NaN;
      let resolved = Number.isFinite(rawNumber)
        ? rawNumber
        : typeof field.defaultValue === "number"
          ? field.defaultValue
          : undefined;
      if (resolved === undefined) {
        continue;
      }
      if (typeof field.min === "number") {
        resolved = Math.max(field.min, resolved);
      }
      if (typeof field.max === "number") {
        resolved = Math.min(field.max, resolved);
      }
      if (field.key === "thinkingBudgetTokens") {
        resolved = resolved >= 1024 ? Math.round(resolved / 1024) * 1024 : 0;
      } else if ((field.step ?? 1) < 1) {
        resolved = Number(resolved.toFixed(2));
      } else {
        resolved = Math.round(resolved);
      }
      if (typeof field.min === "number") {
        resolved = Math.max(field.min, resolved);
      }
      if (typeof field.max === "number") {
        resolved = Math.min(field.max, resolved);
      }
      result[field.key] = resolved;
    } else {
      const text = typeof value === "string" ? value : "";
      const options = field.options ?? [];
      const fallback = typeof field.defaultValue === "string" ? field.defaultValue : options[0]?.value ?? "";
      result[field.key] = options.some((option) => option.value === text) ? text : fallback;
    }
  }
  return result as ModelParams;
}
