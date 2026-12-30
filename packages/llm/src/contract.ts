/**
 * @runfold/llm 的自包含模型接入契约。
 * 本文件不依赖 agent-core、Node 内置模块或任何厂商 SDK，供核心循环与外部调用方安全引用类型。
 */

/** 模型可调参数键（具体支持项由模型元数据决定） */
export type ModelParamKey =
  | "reasoningEffort"
  | "temperature"
  | "topP"
  | "maxOutputTokens"
  | "verbosity"
  | "serviceTier"
  | "thinkingBudgetTokens";

export type ModelParamValue = string | number;
export type ModelParams = Partial<Record<ModelParamKey, ModelParamValue>>;

/** createModelClient 所需的模型配置；产品层的 AgentConfig 是其结构超集 */
export interface ModelClientConfig {
  provider: string;
  baseUrl: string;
  model: string;
  params?: ModelParams;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ImageAttachment {
  /** data:image/...;base64,... 形式的内联图片（归一化后的最终发送内容） */
  dataUrl: string;
  name?: string;
  /** 归一化后的像素尺寸，用于展示与 token 估算 */
  width?: number;
  height?: number;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: ImageAttachment[];
  /** assistant 的思考内容（DeepSeek reasoning_content），带工具调用时需原样回传 */
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
}

export interface ModelRequestOptions {
  signal?: AbortSignal;
  onReasoningDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
}

export interface ModelResponse {
  text: string;
  reasoning?: string;
  usage?: TokenUsage;
  toolCalls: ToolCall[];
}

export interface ModelClient {
  complete(
    messages: ModelMessage[],
    tools: ToolSpec[],
    options: ModelRequestOptions,
  ): Promise<ModelResponse>;
}
