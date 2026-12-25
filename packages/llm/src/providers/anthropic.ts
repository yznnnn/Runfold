import Anthropic, { APIError, APIUserAbortError } from "@anthropic-ai/sdk";
import type {
  ContentBlockParam,
  ImageBlockParam,
  MessageCreateParamsBase,
  MessageParam,
  RedactedThinkingBlockParam,
  TextBlockParam,
  ThinkingBlockParam,
  ToolResultBlockParam,
  ToolUseBlockParam,
  Usage,
} from "@anthropic-ai/sdk/resources/messages/messages";
import type {
  ChatMessage,
  ModelClient,
  ModelRequestOptions,
  ModelResponse,
  TokenUsage,
  ToolCall,
  ToolSpec,
} from "@native-agent/agent-core";

const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_BASE_URL = "https://api.anthropic.com";
const SUPPORTED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return DEFAULT_BASE_URL;
  }
  // Anthropic SDK 会自行拼接 /v1/messages，允许用户按 OpenAI 习惯填写 /v1 后缀
  return trimmed.replace(/\/v1$/, "");
}

function toImageBlock(dataUrl: string): ImageBlockParam | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(dataUrl);
  if (!match) {
    return undefined;
  }
  const mediaType = match[1].toLowerCase().replace(/^image\/jpg$/, "image/jpeg");
  if (!SUPPORTED_IMAGE_TYPES.has(mediaType)) {
    return undefined;
  }
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
      data: match[2],
    },
  };
}

function contentToBlocks(content: string | ContentBlockParam[]): ContentBlockParam[] {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  return content;
}

function mergeMessage(
  out: MessageParam[],
  role: "user" | "assistant",
  blocks: ContentBlockParam[],
): void {
  if (blocks.length === 0) {
    return;
  }
  const last = out[out.length - 1];
  if (last && last.role === role) {
    last.content = [...contentToBlocks(last.content), ...blocks];
    return;
  }
  out.push({ role, content: blocks });
}

function isErrorToolResult(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as unknown;
    return Boolean(
      parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as { error?: unknown }).error === "string",
    );
  } catch {
    return false;
  }
}

function parseUsage(raw: Usage | undefined): TokenUsage | undefined {
  if (!raw) {
    return undefined;
  }
  const cachedTokens = raw.cache_read_input_tokens ?? 0;
  const cacheCreationTokens = raw.cache_creation_input_tokens ?? 0;
  // Anthropic 的 input_tokens 不包含缓存读写部分，累加后与 OpenAI 的 prompt_tokens 口径一致
  const promptTokens = raw.input_tokens + cachedTokens + cacheCreationTokens;
  const completionTokens = raw.output_tokens;
  const reasoningTokens = raw.output_tokens_details?.thinking_tokens;
  return {
    promptTokens,
    completionTokens,
    ...(typeof reasoningTokens === "number" && reasoningTokens > 0
      ? { reasoningTokens }
      : {}),
    ...(typeof raw.cache_read_input_tokens === "number" ? { cachedTokens: raw.cache_read_input_tokens } : {}),
    totalTokens: promptTokens + completionTokens,
  };
}

function errorDetail(error: APIError): string {
  if (error.apiMessage) {
    return error.apiMessage;
  }
  const message = error.message;
  const prefix = `${error.status} `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

function normalizeError(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted || error instanceof APIUserAbortError) {
    return abortError();
  }
  if (error instanceof APIError) {
    if (typeof error.status === "number") {
      const detail = errorDetail(error).slice(0, 500) || "未知错误";
      return new Error(`模型请求失败（HTTP ${error.status}）：${detail}`);
    }
    return new Error(`模型请求失败：${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

export interface AnthropicOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  maxTokens?: number;
  /** 调试日志回调：由宿主在开启调试开关时注入，用于输出实际发送的提示词 */
  debug?: (line: string) => void;
}

/**
 * Anthropic Messages API 客户端。
 * 协议传输（SSE 事件、重试、超时、错误类型、thinking 与 tool_use 拼装）交由官方 SDK，
 * 本适配器负责消息/工具/图片映射、跨协议用量归一化与流式增量回调。
 */
export class AnthropicModelClient implements ModelClient {
  private readonly client: Anthropic;
  /**
   * 记录包含 thinking 的 assistant 原始内容块，按 tool_use id 索引。
   * Anthropic 要求带工具调用的多步循环中原样回传 thinking 块（含签名），
   * 当前轮多 step 内复用时从这里取回；跨轮历史省略 thinking 不影响请求。
   */
  private readonly assistantBlocksByToolCallId = new Map<string, ContentBlockParam[]>();

  constructor(private readonly options: AnthropicOptions) {
    const apiKey = options.apiKey;
    this.client = new Anthropic({
      apiKey: apiKey || "unused",
      baseURL: normalizeBaseUrl(options.baseUrl),
      // 本地代理网关通常无需鉴权，显式置空 Authorization 避免发送占位密钥
      ...(apiKey ? {} : { defaultHeaders: { Authorization: null } }),
    });
  }

  async complete(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    this.logDebug(messages, tools);
    try {
      return await this.runCompletion(messages, tools, requestOptions);
    } catch (error) {
      throw normalizeError(error, requestOptions.signal);
    }
  }

  private async runCompletion(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    const params = this.buildParams(messages, tools);
    const stream = this.client.messages.stream(params, { signal: requestOptions.signal });
    stream.on("text", (delta) => requestOptions.onTextDelta?.(delta));
    stream.on("thinking", (delta) => requestOptions.onReasoningDelta?.(delta));
    const final = await stream.finalMessage();

    let text = "";
    let reasoning = "";
    const toolCalls: ToolCall[] = [];
    const sendableBlocks: ContentBlockParam[] = [];
    let hasThinking = false;

    for (const block of final.content) {
      if (block.type === "text") {
        text += block.text;
        if (block.text) {
          const textBlock: TextBlockParam = { type: "text", text: block.text };
          sendableBlocks.push(textBlock);
        }
      } else if (block.type === "thinking") {
        reasoning += block.thinking;
        hasThinking = true;
        const thinkingBlock: ThinkingBlockParam = {
          type: "thinking",
          thinking: block.thinking,
          signature: block.signature,
        };
        sendableBlocks.push(thinkingBlock);
      } else if (block.type === "redacted_thinking") {
        hasThinking = true;
        const redactedBlock: RedactedThinkingBlockParam = {
          type: "redacted_thinking",
          data: block.data,
        };
        sendableBlocks.push(redactedBlock);
      } else if (block.type === "tool_use") {
        const args =
          block.input && typeof block.input === "object" && !Array.isArray(block.input)
            ? (block.input as Record<string, unknown>)
            : {};
        toolCalls.push({ id: block.id, name: block.name, arguments: args });
        const toolBlock: ToolUseBlockParam = {
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: block.input,
        };
        sendableBlocks.push(toolBlock);
      }
    }

    if (hasThinking) {
      for (const call of toolCalls) {
        this.assistantBlocksByToolCallId.set(call.id, sendableBlocks);
      }
    }

    const usage = parseUsage(final.usage);
    return {
      text,
      reasoning: reasoning || undefined,
      ...(usage ? { usage } : {}),
      toolCalls,
    };
  }

  private buildParams(messages: ChatMessage[], tools: ToolSpec[]): MessageCreateParamsBase {
    const systemTexts = messages
      .filter((message) => message.role === "system" && message.content)
      .map((message) => message.content);
    const params: MessageCreateParamsBase = {
      model: this.options.model,
      max_tokens: this.options.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: this.toMessages(messages),
    };
    if (systemTexts.length > 0) {
      params.system = systemTexts.join("\n\n");
    }
    if (tools.length > 0) {
      params.tools = tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters as unknown as { type: "object"; [k: string]: unknown },
      }));
      params.tool_choice = { type: "auto" };
    }
    return params;
  }

  private toMessages(messages: ChatMessage[]): MessageParam[] {
    const out: MessageParam[] = [];
    for (const message of messages) {
      if (message.role === "system") {
        continue;
      }
      if (message.role === "assistant") {
        this.appendAssistant(out, message);
        continue;
      }
      if (message.role === "tool") {
        const block: ToolResultBlockParam = {
          type: "tool_result",
          tool_use_id: message.toolCallId ?? "",
          content: message.content,
        };
        if (isErrorToolResult(message.content)) {
          block.is_error = true;
        }
        mergeMessage(out, "user", [block]);
        continue;
      }
      // user：图片按界面顺序插入 [图片 N] 标记，与 OpenAI 适配器保持一致的编号语义
      const blocks: ContentBlockParam[] = [];
      if (message.images && message.images.length > 0) {
        message.images.forEach((image, index) => {
          blocks.push({ type: "text", text: `[图片 ${index + 1}]` });
          const imageBlock = toImageBlock(image.dataUrl);
          if (imageBlock) {
            blocks.push(imageBlock);
          }
        });
      }
      if (message.content) {
        blocks.push({ type: "text", text: message.content });
      }
      mergeMessage(out, "user", blocks);
    }
    return out;
  }

  private appendAssistant(out: MessageParam[], message: ChatMessage): void {
    if (message.toolCalls && message.toolCalls.length > 0) {
      const cached = this.assistantBlocksByToolCallId.get(message.toolCalls[0].id);
      if (cached) {
        mergeMessage(out, "assistant", [...cached]);
        return;
      }
      const blocks: ContentBlockParam[] = [];
      if (message.content) {
        blocks.push({ type: "text", text: message.content });
      }
      for (const call of message.toolCalls) {
        const toolBlock: ToolUseBlockParam = {
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.arguments,
        };
        blocks.push(toolBlock);
      }
      mergeMessage(out, "assistant", blocks);
      return;
    }
    if (message.content) {
      mergeMessage(out, "assistant", [{ type: "text", text: message.content }]);
    }
  }

  private logDebug(messages: ChatMessage[], tools: ToolSpec[]): void {
    if (!this.options.debug) {
      return;
    }
    const system = messages.find((message) => message.role === "system");
    const systemText = typeof system?.content === "string" ? system.content : "";
    this.options.debug(
      `[model request] model=${this.options.model} messages=${messages.length} tools=${tools.length} roles=${messages
        .map((message) => message.role)
        .join(",")} systemChars=${systemText.length}\n----- system prompt -----\n${systemText}\n----- end system prompt -----`,
    );
  }
}
