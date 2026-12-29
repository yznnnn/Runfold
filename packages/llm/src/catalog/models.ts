import type { ModelMetadata } from "./types.ts";

/**
 * 各厂商预设的模型能力元数据（用于设置界面带出默认能力，用户仍可手动覆盖）。
 * 参数以各家官方文档为准，随模型更新在此维护。
 */
export const MODEL_CATALOG = {
  mock: [] as readonly ModelMetadata[],
  openai: [
    {
      id: "gpt-4o-mini",
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      supportsVision: true,
      supportsTools: true,
      reasoning: false,
    },
  ] as readonly ModelMetadata[],
  // SIWC 可用模型随 ChatGPT 账号动态变化，通过 /v1/models 拉取，不在此静态维护
  siwc: [] as readonly ModelMetadata[],
  // OpenRouter 模型目录由 /api/v1/models 动态返回，不在此静态维护
  openrouter: [] as readonly ModelMetadata[],
  anthropic: [
    {
      id: "claude-sonnet-4-5",
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      supportsVision: true,
      supportsTools: true,
      reasoning: true,
    },
  ] as readonly ModelMetadata[],
  deepseek: [
    {
      id: "deepseek-flash",
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      supportsVision: true,
      supportsTools: true,
      reasoning: true,
      reasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
    },
    {
      id: "deepseek-v4-pro",
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      supportsVision: false,
      supportsTools: true,
      reasoning: true,
      reasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
    },
  ] as readonly ModelMetadata[],
  minimax: [
    {
      id: "DeepSeek-Flash",
      name: "DeepSeek V4.1 Flash",
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      supportsVision: true,
      supportsTools: true,
      reasoning: true,
      reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "high",
    },
    {
      id: "MiniMax-M4",
      contextWindow: 1_000_000,
      maxOutputTokens: 262_144,
      supportsVision: true,
      supportsTools: true,
      reasoning: true,
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "high",
    },
    {
      id: "MiniMax-M3.1-Flash",
      contextWindow: 1_000_000,
      maxOutputTokens: 524_288,
      supportsVision: true,
      supportsTools: true,
      reasoning: true,
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "max",
    },
    {
      id: "MiniMax-M3",
      contextWindow: 1_000_000,
      maxOutputTokens: 524_288,
      supportsVision: true,
      supportsTools: true,
      reasoning: true,
    },
  ] as readonly ModelMetadata[],
};
