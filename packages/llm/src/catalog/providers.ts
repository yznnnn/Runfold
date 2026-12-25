import { MODEL_CATALOG } from "./models.ts";
import type { ProviderPreset } from "./types.ts";

/**
 * 厂商预设表：一条预设 = 选定协议 + 该协议的参数取值。
 * 新增厂商时优先只改这里与 models.ts；只有出现全新协议形态才新增适配器。
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "mock",
    label: "Mock（离线演示）",
    protocol: "mock",
    defaultBaseUrl: "",
    defaultModel: "",
    defaultSupportsVision: true,
    defaultContextWindow: 128_000,
    models: MODEL_CATALOG.mock,
  },
  {
    id: "openai",
    label: "OpenAI 兼容接口",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    defaultSupportsVision: true,
    defaultContextWindow: 128_000,
    models: MODEL_CATALOG.openai,
  },
  {
    id: "anthropic",
    label: "Anthropic（Claude）",
    protocol: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-5",
    defaultSupportsVision: true,
    defaultContextWindow: 200_000,
    models: MODEL_CATALOG.anthropic,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
    defaultSupportsVision: true,
    defaultContextWindow: 1_048_576,
    models: MODEL_CATALOG.deepseek,
    balance: "deepseek",
    modelsApi: "deepseek",
    compat: {
      reasoningFields: ["reasoning_content", "reasoning"],
      cacheHitFields: ["prompt_cache_hit_tokens"],
    },
  },
  {
    id: "deepseek-anthropic",
    label: "DeepSeek（Anthropic 兼容）",
    protocol: "anthropic",
    defaultBaseUrl: "https://api.deepseek.com/anthropic",
    defaultModel: "deepseek-flash",
    defaultSupportsVision: true,
    defaultContextWindow: 1_048_576,
    models: MODEL_CATALOG.deepseek,
    balance: "deepseek",
    modelsApi: "deepseek",
  },
  {
    id: "minimax",
    label: "MiniMax",
    protocol: "openai-chat",
    defaultBaseUrl: "https://api.minimax.cn/v1",
    defaultModel: "MiniMax-M4",
    defaultSupportsVision: true,
    defaultContextWindow: 1_000_000,
    models: MODEL_CATALOG.minimax,
    modelsApi: "minimax",
    quota: "minimax-mplan",
    compat: {
      reasoningFields: ["reasoning_content", "reasoning"],
    },
  },
  {
    id: "minimax-anthropic",
    label: "MiniMax（Anthropic 兼容）",
    protocol: "anthropic",
    defaultBaseUrl: "https://api.minimax.cn/anthropic",
    defaultModel: "MiniMax-M4",
    defaultSupportsVision: true,
    defaultContextWindow: 1_000_000,
    models: MODEL_CATALOG.minimax,
    modelsApi: "minimax",
    quota: "minimax-mplan",
  },
];
