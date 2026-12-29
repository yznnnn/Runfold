export type ProtocolId = "mock" | "openai-chat" | "openai-responses" | "anthropic";

export type BalanceProviderId = "deepseek" | "moonshot" | "openrouter";

export type ModelsApiId = "deepseek" | "minimax" | "siwc" | "openrouter";

/** 鉴权方式：静态 API Key 或 ChatGPT 订阅 OAuth（SIWC） */
export type AuthMode = "api-key" | "siwc";

export type QuotaProviderId = "minimax-mplan";

export interface ModelServiceTier {
  id: string;
  name?: string;
  description?: string;
}

export interface ModelMetadata {
  id: string;
  name?: string;
  contextWindow: number;
  maxOutputTokens?: number;
  supportsVision: boolean;
  supportsTools?: boolean;
  reasoning?: boolean;
  reasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
  verbosityLevels?: readonly string[];
  defaultVerbosity?: string;
  serviceTiers?: readonly ModelServiceTier[];
  defaultServiceTier?: string | null;
}

/** OpenAI 兼容协议下按预设声明的少量差异，能由适配器宽容处理的别名不放进来 */
export interface OpenAICompatOptions {
  /** 流式 delta / 非流式 message 中推理文本字段的读取优先级 */
  reasoningFields?: readonly string[];
  /** 缓存命中 token 字段路径（支持点路径）的读取优先级 */
  cacheHitFields?: readonly string[];
  /** 是否在请求中发送 stream_options.include_usage，默认 true */
  streamUsage?: boolean;
}

export interface ProviderPreset {
  id: string;
  label: string;
  protocol: ProtocolId;
  /** 可选：鉴权方式，缺省为静态 API Key */
  auth?: AuthMode;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultSupportsVision: boolean;
  defaultContextWindow: number;
  models: readonly ModelMetadata[];
  /** 可选：对应余额探测实现 */
  balance?: BalanceProviderId;
  /** 可选：对应动态模型列表接口实现 */
  modelsApi?: ModelsApiId;
  /** 可选：对应额度查询接口实现 */
  quota?: QuotaProviderId;
  /** 可选：仅 openai-chat 协议使用的兼容参数 */
  compat?: OpenAICompatOptions;
}
