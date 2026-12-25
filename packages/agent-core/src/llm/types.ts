import type { ChatMessage, TokenUsage, ToolCall, ToolSpec } from "../types.ts";

/**
 * 模型端口契约：loop 只依赖以下类型与 ModelClient，不感知任何厂商协议。
 * 协议适配器与厂商预设位于 @native-agent/llm，负责请求映射、流式解析与结果归一化。
 */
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
    messages: ChatMessage[],
    tools: ToolSpec[],
    options: ModelRequestOptions,
  ): Promise<ModelResponse>;
}
