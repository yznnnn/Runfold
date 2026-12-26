import OpenAI, { APIError, APIUserAbortError } from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions/completions";
import type {
  ChatMessage,
  ModelClient,
  ModelParams,
  ModelRequestOptions,
  ModelResponse,
  TokenUsage,
  ToolCall,
  ToolSpec,
} from "@native-agent/agent-core";
import type { OpenAICompatOptions } from "../catalog/types.ts";
import { logModelRequest } from "../shared/debug.ts";
import {
  abortError,
  formatHttpError,
  formatRequestError,
  stripStatusPrefix,
} from "../shared/errors.ts";

const DEFAULT_REASONING_FIELDS = ["reasoning_content", "reasoning"] as const;
const DEFAULT_CACHE_HIT_FIELDS = [
  "prompt_cache_hit_tokens",
  "prompt_tokens_details.cached_tokens",
] as const;

function readPath(record: Record<string, unknown>, path: string): unknown {
  let current: unknown = record;
  for (const key of path.split(".")) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function readNumberByPath(record: Record<string, unknown>, paths: readonly string[]): number | undefined {
  for (const path of paths) {
    const value = readPath(record, path);
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function readStringField(record: Record<string, unknown>, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function parseUsage(raw: unknown, cacheHitFields: readonly string[]): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const promptTokens = num(record.prompt_tokens);
  const completionTokens = num(record.completion_tokens);
  const totalTokens = num(record.total_tokens);
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  const reasoningTokens = readNumberByPath(record, ["completion_tokens_details.reasoning_tokens"]);
  const cachedTokens = readNumberByPath(record, cacheHitFields);
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface OpenAIRequestMessage {
  role: string;
  content: string | null | OpenAIContentPart[];
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface PartialToolCall {
  id: string;
  name: string;
  args: string;
}

function toOpenAIMessages(messages: ChatMessage[]): OpenAIRequestMessage[] {
  return messages.map((message) => {
    if (message.role === "assistant") {
      const reasoning = message.reasoning ? { reasoning_content: message.reasoning } : {};
      if (message.toolCalls && message.toolCalls.length > 0) {
        return {
          role: "assistant",
          content: message.content || null,
          ...reasoning,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments ?? {}),
            },
          })),
        };
      }
      return { role: "assistant", content: message.content, ...reasoning };
    }
    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        content: message.content,
      };
    }
    if (message.role === "user" && message.images && message.images.length > 0) {
      const parts: OpenAIContentPart[] = [];
      // 按界面显示顺序给图片加编号标记，让模型能把用户提示中的 #1 / 第 2 张对应到具体图片
      message.images.forEach((image, index) => {
        parts.push({ type: "text", text: `[图片 ${index + 1}]` });
        parts.push({ type: "image_url", image_url: { url: image.dataUrl } });
      });
      if (message.content) {
        parts.push({ type: "text", text: message.content });
      }
      return { role: "user", content: parts };
    }
    return { role: message.role, content: message.content };
  });
}

function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function errorDetail(error: APIError): string {
  const body = error.error;
  if (typeof body === "string") {
    return body;
  }
  if (body && typeof body === "object") {
    try {
      return JSON.stringify(body);
    } catch {
      // 序列化失败时退回 SDK 拼装的 message
    }
  }
  return stripStatusPrefix(error.message, error.status);
}

function normalizeError(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted || error instanceof APIUserAbortError) {
    return abortError();
  }
  if (error instanceof APIError) {
    if (typeof error.status === "number") {
      return formatHttpError(error.status, errorDetail(error));
    }
    return formatRequestError(error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

interface StreamingDelta {
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: unknown;
  [key: string]: unknown;
}

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  compat?: OpenAICompatOptions;
  /** 模型生成参数覆盖值（由模型配置保存） */
  params?: ModelParams;
  /** 可选：自定义 fetch 实现（如经代理转发） */
  fetch?: typeof fetch;
  /** 调试日志回调：由宿主在开启调试开关时注入，用于输出实际发送的提示词 */
  debug?: (line: string) => void;
}

/**
 * OpenAI 兼容 Chat Completions 客户端。
 * 协议传输（SSE 解析、重试、超时、错误类型）交由官方 openai SDK，
 * 本适配器负责请求映射、推理/缓存字段归一化与流式增量回调。
 */
export class OpenAICompatibleModelClient implements ModelClient {
  private readonly client: OpenAI;

  constructor(private readonly options: OpenAICompatibleOptions) {
    const apiKey = options.apiKey;
    this.client = new OpenAI({
      apiKey: apiKey || "unused",
      baseURL: options.baseUrl.replace(/\/+$/, ""),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      // 本地模型网关通常无需鉴权，显式置空 Authorization 避免发送占位密钥
      ...(apiKey ? {} : { defaultHeaders: { Authorization: null } }),
    });
  }

  private get reasoningFields(): readonly string[] {
    return this.options.compat?.reasoningFields ?? DEFAULT_REASONING_FIELDS;
  }

  private get cacheHitFields(): readonly string[] {
    return this.options.compat?.cacheHitFields ?? DEFAULT_CACHE_HIT_FIELDS;
  }

  async complete(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    logModelRequest(this.options.debug, this.options.model, messages, tools);
    try {
      return await this.streamCompletion(messages, tools, requestOptions);
    } catch (error) {
      throw normalizeError(error, requestOptions.signal);
    }
  }

  private buildBody(
    messages: ChatMessage[],
    tools: ToolSpec[],
    stream: boolean,
  ): ChatCompletionCreateParamsStreaming | ChatCompletionCreateParamsNonStreaming {
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: toOpenAIMessages(messages),
      stream,
    };
    const params = this.options.params;
    if (params) {
      if (typeof params.temperature === "number") {
        body.temperature = params.temperature;
      }
      if (typeof params.topP === "number") {
        body.top_p = params.topP;
      }
      if (typeof params.maxOutputTokens === "number") {
        body.max_tokens = params.maxOutputTokens;
      }
      if (typeof params.reasoningEffort === "string" && params.reasoningEffort) {
        body.reasoning_effort = params.reasoningEffort;
      }
    }
    if (stream && this.options.compat?.streamUsage !== false) {
      body.stream_options = { include_usage: true };
    }
    if (tools.length > 0) {
      body.tools = tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      body.tool_choice = "auto";
    }
    return body as unknown as
      | ChatCompletionCreateParamsStreaming
      | ChatCompletionCreateParamsNonStreaming;
  }

  private async streamCompletion(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    const stream = await this.client.chat.completions.create(
      this.buildBody(messages, tools, true) as ChatCompletionCreateParamsStreaming,
      { signal: requestOptions.signal },
    );

    let text = "";
    let reasoning = "";
    let usage: TokenUsage | undefined;
    let receivedChunk = false;
    const partials = new Map<number, PartialToolCall>();

    for await (const chunk of stream) {
      receivedChunk = true;
      const payload = chunk as unknown as { usage?: unknown; choices?: unknown };
      const parsedUsage = parseUsage(payload.usage, this.cacheHitFields);
      if (parsedUsage) {
        usage = parsedUsage;
      }
      const choices = payload.choices;
      if (!Array.isArray(choices) || choices.length === 0) {
        continue;
      }
      const delta = (choices[0] as { delta?: StreamingDelta }).delta;
      if (!delta) {
        continue;
      }

      const reasoningDelta = readStringField(delta, this.reasoningFields);
      if (reasoningDelta) {
        reasoning += reasoningDelta;
        requestOptions.onReasoningDelta?.(reasoningDelta);
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        requestOptions.onTextDelta?.(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawCall of delta.tool_calls) {
          const call = rawCall as {
            index?: unknown;
            id?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          };
          const index = typeof call.index === "number" ? call.index : 0;
          let partial = partials.get(index);
          if (!partial) {
            partial = { id: "", name: "", args: "" };
            partials.set(index, partial);
          }
          if (typeof call.id === "string" && call.id) {
            partial.id = call.id;
          }
          if (call.function) {
            if (typeof call.function.name === "string") {
              partial.name += call.function.name;
            }
            if (typeof call.function.arguments === "string") {
              partial.args += call.function.arguments;
            }
          }
        }
      }
    }

    // 部分网关忽略 stream 参数直接返回普通 JSON：SDK 的 SSE 迭代器不会产出任何 chunk，此时退回非流式请求
    if (!receivedChunk) {
      return this.nonStreamCompletion(messages, tools, requestOptions);
    }

    const toolCalls: ToolCall[] = [...partials.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, partial]) => ({
        id: partial.id || `call_${index}`,
        name: partial.name,
        arguments: parseArgs(partial.args),
      }))
      .filter((call) => call.name.length > 0);

    return {
      text,
      reasoning: reasoning || undefined,
      ...(usage ? { usage } : {}),
      toolCalls,
    };
  }

  private async nonStreamCompletion(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    const completion = await this.client.chat.completions.create(
      this.buildBody(messages, tools, false) as ChatCompletionCreateParamsNonStreaming,
      { signal: requestOptions.signal },
    );
    const payload = completion as unknown as {
      usage?: unknown;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };
    const message = payload.choices?.[0]?.message;
    const usage = parseUsage(payload.usage, this.cacheHitFields);
    const text = typeof message?.content === "string" ? message.content : "";
    const reasoning = message
      ? (readStringField(message as Record<string, unknown>, this.reasoningFields) ?? "")
      : "";
    if (reasoning) {
      requestOptions.onReasoningDelta?.(reasoning);
    }
    if (text) {
      requestOptions.onTextDelta?.(text);
    }
    const toolCalls: ToolCall[] = (message?.tool_calls ?? [])
      .map((call, index) => ({
        id: call.id || `call_${index}`,
        name: call.function?.name ?? "",
        arguments: parseArgs(call.function?.arguments),
      }))
      .filter((call) => call.name.length > 0);
    return {
      text,
      reasoning: reasoning || undefined,
      ...(usage ? { usage } : {}),
      toolCalls,
    };
  }
}
