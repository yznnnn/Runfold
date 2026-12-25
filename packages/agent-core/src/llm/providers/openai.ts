import type { ChatMessage, TokenUsage, ToolCall, ToolSpec } from "../../types.ts";
import type { ModelClient, ModelRequestOptions, ModelResponse } from "../types.ts";

function parseUsage(raw: unknown): TokenUsage | undefined {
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
  const completionDetails =
    record.completion_tokens_details && typeof record.completion_tokens_details === "object"
      ? (record.completion_tokens_details as Record<string, unknown>)
      : {};
  const promptDetails =
    record.prompt_tokens_details && typeof record.prompt_tokens_details === "object"
      ? (record.prompt_tokens_details as Record<string, unknown>)
      : {};
  const reasoningTokens = num(completionDetails.reasoning_tokens);
  const cachedTokens =
    num(record.prompt_cache_hit_tokens) ?? num(promptDetails.cached_tokens);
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

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** 调试日志回调：由宿主在开启调试开关时注入，用于输出实际发送的提示词 */
  debug?: (line: string) => void;
}

/**
 * 最小可用的 OpenAI 兼容 Chat Completions 客户端。
 * 支持流式文本、工具调用，以及部分服务忽略 stream 时返回的非流式 JSON。
 */
export class OpenAICompatibleModelClient implements ModelClient {
  constructor(private readonly options: OpenAICompatibleOptions) {}

  async complete(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    const url = `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: toOpenAIMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
    };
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

    if (this.options.debug) {
      const system = messages.find((message) => message.role === "system");
      const systemText = typeof system?.content === "string" ? system.content : "";
      this.options.debug(
        `[model request] model=${this.options.model} messages=${messages.length} tools=${tools.length} roles=${messages
          .map((message) => message.role)
          .join(",")} systemChars=${systemText.length}\n----- system prompt -----\n${systemText}\n----- end system prompt -----`,
      );
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (this.options.apiKey) {
      headers.Authorization = `Bearer ${this.options.apiKey}`;
    }

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: requestOptions.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `模型请求失败（HTTP ${response.status}）：${errorText.slice(0, 500) || response.statusText}`,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      return this.readNonStreamResponse(response, requestOptions);
    }

    if (!response.body) {
      throw new Error("模型响应没有 body，无法读取流式内容");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let reasoning = "";
    let usage: TokenUsage | undefined;
    let finished = false;
    const partials = new Map<number, PartialToolCall>();

    const handleData = (data: string) => {
      if (!data || data === "[DONE]") {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      const payload = parsed as { usage?: unknown; choices?: unknown };
      const parsedUsage = parseUsage(payload.usage);
      if (parsedUsage) {
        usage = parsedUsage;
      }
      const choices = payload.choices;
      if (!Array.isArray(choices) || choices.length === 0) {
        return;
      }
      const delta = (choices[0] as { delta?: unknown }).delta as
        | {
            content?: unknown;
            reasoning_content?: unknown;
            tool_calls?: unknown;
          }
        | undefined;
      if (!delta) {
        return;
      }

      if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        reasoning += delta.reasoning_content;
        requestOptions.onReasoningDelta?.(delta.reasoning_content);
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
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.replace(/\r$/, "");
      if (!line.startsWith("data:")) {
        return;
      }
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        finished = true;
        return;
      }
      handleData(data);
    };

    while (!finished) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (!finished && newlineIndex >= 0) {
        handleLine(buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
      }
    }

    if (!finished) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        handleLine(buffer);
      }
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

  private async readNonStreamResponse(
    response: Response,
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    const payload = (await response.json()) as {
      usage?: unknown;
      choices?: Array<{
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };
    const message = payload.choices?.[0]?.message;
    const usage = parseUsage(payload.usage);
    const text = typeof message?.content === "string" ? message.content : "";
    const reasoning =
      typeof message?.reasoning_content === "string" ? message.reasoning_content : "";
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
