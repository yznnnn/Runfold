import OpenAI, { APIError, APIUserAbortError } from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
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
import { logModelRequest } from "../shared/debug.ts";
import {
  abortError,
  formatHttpError,
  formatRequestError,
  stripStatusPrefix,
} from "../shared/errors.ts";

/** SIWC（ChatGPT 订阅）专属错误码的中文提示，保留原始 code 便于排查 */
const SIWC_ERROR_HINTS: Record<string, string> = {
  subscription_sharing_user_not_eligible: "当前 ChatGPT 账号或工作区不可使用订阅额度",
  subscription_sharing_usage_limit_exceeded:
    "ChatGPT 订阅额度已达上限，可在 ChatGPT 设置 → Usage（https://chatgpt.com/settings/usage）查看或调整额度",
  subscription_sharing_usage_unavailable: "ChatGPT 订阅额度服务暂时不可用，请稍后重试",
  subscription_sharing_unsupported_capability: "当前请求包含该来源不支持的字段或能力",
  subscription_sharing_route_not_supported: "当前接口路径不受支持，SIWC 仅支持 /v1/responses",
  subscription_sharing_invalid_user: "ChatGPT 订阅身份校验失败，请在设置中重新登录",
  subscription_sharing_user_unavailable: "ChatGPT 账号或工作区信息暂时不可用，请稍后重试",
  chatpass_v2_scope_not_authorized:
    "当前授权缺少使用 ChatGPT 订阅额度的权限，请重新登录并同意授权",
  chatpass_v2_invalid_authorization_context:
    "当前授权上下文无效，请重新登录并同意授权",
};

export function describeResponsesError(
  code: string | null | undefined,
  message: string | null | undefined,
  param?: string | null,
): string {
  const detail = [message, param ? `(param: ${param})` : ""].filter(Boolean).join(" ");
  if (code && SIWC_ERROR_HINTS[code]) {
    return `${SIWC_ERROR_HINTS[code]} [${code}]${detail ? `：${detail}` : ""}`;
  }
  if (code) {
    return `${code}${detail ? `：${detail}` : ""}`;
  }
  return detail || "未知错误";
}

function apiErrorDetail(error: APIError): string {
  const body = error.error;
  if (typeof body === "string") {
    return body;
  }
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const nested =
      record.error && typeof record.error === "object"
        ? (record.error as Record<string, unknown>)
        : record;
    const code = typeof nested.code === "string" ? nested.code : undefined;
    const message =
      typeof nested.message === "string"
        ? nested.message
        : typeof record.detail === "string"
          ? record.detail
          : undefined;
    const param = typeof nested.param === "string" ? nested.param : undefined;
    if (code || message || param) {
      return describeResponsesError(code, message, param);
    }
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
      return formatHttpError(error.status, apiErrorDetail(error));
    }
    return formatRequestError(error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

type ResponsesContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string };

/** ChatMessage[] → Responses input items；system 消息合并到 instructions */
function toResponsesInput(messages: ChatMessage[]): {
  instructions?: string;
  input: Record<string, unknown>[];
} {
  const systemParts: string[] = [];
  const input: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      if (message.content) {
        systemParts.push(message.content);
      }
      continue;
    }
    if (message.role === "user") {
      if (message.images && message.images.length > 0) {
        const content: ResponsesContentPart[] = [];
        // 与界面显示顺序一致，图片前插入编号标记，便于模型对应 #1 / 第 2 张
        message.images.forEach((image, index) => {
          content.push({ type: "input_text", text: `[图片 ${index + 1}]` });
          content.push({ type: "input_image", image_url: image.dataUrl });
        });
        if (message.content) {
          content.push({ type: "input_text", text: message.content });
        }
        input.push({ role: "user", content });
      } else if (message.content) {
        input.push({ role: "user", content: message.content });
      }
      continue;
    }
    if (message.role === "assistant") {
      if (message.content) {
        input.push({ role: "assistant", content: message.content });
      }
      for (const call of message.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        });
      }
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId ?? "",
        output: message.content,
      });
    }
  }
  return {
    ...(systemParts.length > 0 ? { instructions: systemParts.join("\n\n") } : {}),
    input,
  };
}

function toResponsesTools(tools: ToolSpec[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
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

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const usage = raw as Record<string, unknown>;
  const inputTokens = readNumber(usage.input_tokens);
  const outputTokens = readNumber(usage.output_tokens);
  const totalTokens = readNumber(usage.total_tokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  const inputDetails =
    usage.input_tokens_details && typeof usage.input_tokens_details === "object"
      ? (usage.input_tokens_details as Record<string, unknown>)
      : {};
  const outputDetails =
    usage.output_tokens_details && typeof usage.output_tokens_details === "object"
      ? (usage.output_tokens_details as Record<string, unknown>)
      : {};
  const cachedTokens = readNumber(inputDetails.cached_tokens);
  const reasoningTokens = readNumber(outputDetails.reasoning_tokens);
  return {
    promptTokens: inputTokens ?? 0,
    completionTokens: outputTokens ?? 0,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

interface ResponsesFunctionCallItem {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
}

interface ResponsesOutputMessageItem {
  type?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface ResponsesStreamEvent {
  type?: string;
  delta?: string;
  item_id?: string;
  output_index?: number;
  item?: ResponsesFunctionCallItem & ResponsesOutputMessageItem;
  arguments?: string;
  code?: string | null;
  message?: string | null;
  param?: string | null;
  response?: {
    error?: { code?: string | null; message?: string | null; param?: string | null } | null;
    incomplete_details?: { reason?: string | null } | null;
    output?: Array<ResponsesFunctionCallItem & ResponsesOutputMessageItem>;
    output_text?: string;
    usage?: unknown;
  };
}

interface PartialCall {
  order: number;
  callId: string;
  name: string;
  args: string;
}

function callKey(itemId: string | undefined, outputIndex: number | undefined): string {
  return itemId ?? `idx_${outputIndex ?? 0}`;
}

function extractOutputText(response: ResponsesStreamEvent["response"]): string {
  if (!response) {
    return "";
  }
  if (typeof response.output_text === "string" && response.output_text) {
    return response.output_text;
  }
  const parts: string[] = [];
  for (const item of response.output ?? []) {
    if (item.type !== "message") {
      continue;
    }
    for (const part of item.content ?? []) {
      if (part.type === "output_text" && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
  }
  return parts.join("");
}

export interface ResponsesModelOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** 动态访问令牌提供者（如 SIWC OAuth token），优先于 apiKey */
  tokenProvider?: () => Promise<string>;
  /** 模型生成参数覆盖值 */
  params?: ModelParams;
  /** 可选：自定义 fetch 实现（如经代理转发） */
  fetch?: typeof fetch;
  /** 调试日志回调：由宿主在开启调试开关时注入，用于输出实际发送的提示词 */
  debug?: (line: string) => void;
}

/**
 * OpenAI Responses API 客户端（SIWC 订阅额度走此协议）。
 * 请求固定 store=false + stream=true，系统提示词走 instructions，
 * 不发送 temperature / max_output_tokens 等该来源不支持的字段。
 */
export class ResponsesModelClient implements ModelClient {
  private client?: OpenAI;
  private clientKey?: string;

  constructor(private readonly options: ResponsesModelOptions) {}

  private createClient(apiKey: string | undefined): OpenAI {
    return new OpenAI({
      apiKey: apiKey || "unused",
      baseURL: this.options.baseUrl.replace(/\/+$/, ""),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      // 本地网关或未配置鉴权时显式置空 Authorization，避免发送占位密钥
      ...(apiKey ? {} : { defaultHeaders: { Authorization: null } }),
    });
  }

  private async resolveClient(): Promise<OpenAI> {
    const key = this.options.tokenProvider
      ? await this.options.tokenProvider()
      : this.options.apiKey;
    const normalized = key ?? "";
    if (!this.client || this.clientKey !== normalized) {
      this.client = this.createClient(key);
      this.clientKey = normalized;
    }
    return this.client;
  }

  async complete(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    logModelRequest(this.options.debug, this.options.model, messages, tools);
    try {
      return await this.streamResponse(messages, tools, requestOptions);
    } catch (error) {
      throw normalizeError(error, requestOptions.signal);
    }
  }

  private async streamResponse(
    messages: ChatMessage[],
    tools: ToolSpec[],
    requestOptions: ModelRequestOptions,
  ): Promise<ModelResponse> {
    const client = await this.resolveClient();
    const { instructions, input } = toResponsesInput(messages);
    const body: Record<string, unknown> = {
      model: this.options.model,
      input,
      store: false,
      stream: true,
    };
    const params = this.options.params;
    if (params) {
      if (typeof params.reasoningEffort === "string" && params.reasoningEffort) {
        body.reasoning = { effort: params.reasoningEffort };
      }
      if (typeof params.verbosity === "string" && params.verbosity) {
        body.text = { verbosity: params.verbosity };
      }
      if (typeof params.serviceTier === "string" && params.serviceTier) {
        body.service_tier = params.serviceTier;
      }
    }
    if (instructions) {
      body.instructions = instructions;
    }
    if (tools.length > 0) {
      body.tools = toResponsesTools(tools);
      body.tool_choice = "auto";
    }

    const stream = await client.responses.create(
      body as unknown as ResponseCreateParamsStreaming,
      { signal: requestOptions.signal },
    );

    let text = "";
    let reasoning = "";
    let usage: TokenUsage | undefined;
    let completed = false;
    const partialCalls = new Map<string, PartialCall>();

    for await (const raw of stream) {
      const event = raw as unknown as ResponsesStreamEvent;
      switch (event.type) {
        case "response.output_text.delta": {
          if (typeof event.delta === "string" && event.delta.length > 0) {
            text += event.delta;
            requestOptions.onTextDelta?.(event.delta);
          }
          break;
        }
        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta": {
          if (typeof event.delta === "string" && event.delta.length > 0) {
            reasoning += event.delta;
            requestOptions.onReasoningDelta?.(event.delta);
          }
          break;
        }
        case "response.output_item.added": {
          const item = event.item;
          if (item?.type === "function_call") {
            const key = callKey(item.id ?? event.item_id, event.output_index);
            partialCalls.set(key, {
              order: event.output_index ?? partialCalls.size,
              callId: item.call_id ?? "",
              name: item.name ?? "",
              args: typeof item.arguments === "string" ? item.arguments : "",
            });
          }
          break;
        }
        case "response.function_call_arguments.delta": {
          if (typeof event.delta === "string") {
            const key = callKey(event.item_id, event.output_index);
            const partial = partialCalls.get(key);
            if (partial) {
              partial.args += event.delta;
            } else {
              partialCalls.set(key, {
                order: event.output_index ?? partialCalls.size,
                callId: "",
                name: "",
                args: event.delta,
              });
            }
          }
          break;
        }
        case "response.function_call_arguments.done": {
          const key = callKey(event.item_id, event.output_index);
          const partial = partialCalls.get(key);
          if (partial && typeof event.arguments === "string") {
            partial.args = event.arguments;
          }
          break;
        }
        case "response.output_item.done": {
          const item = event.item;
          if (item?.type === "function_call") {
            const key = callKey(item.id ?? event.item_id, event.output_index);
            const existing = partialCalls.get(key);
            partialCalls.set(key, {
              order: existing?.order ?? event.output_index ?? partialCalls.size,
              callId: item.call_id || existing?.callId || "",
              name: item.name || existing?.name || "",
              args:
                typeof item.arguments === "string" && item.arguments
                  ? item.arguments
                  : (existing?.args ?? ""),
            });
          }
          break;
        }
        case "response.completed": {
          completed = true;
          usage = parseUsage(event.response?.usage);
          if (!text) {
            const fallbackText = extractOutputText(event.response);
            if (fallbackText) {
              text = fallbackText;
              requestOptions.onTextDelta?.(fallbackText);
            }
          }
          (event.response?.output ?? []).forEach((item, index) => {
            if (item.type !== "function_call") {
              return;
            }
            const key = callKey(item.id ?? item.call_id, index);
            const existing = partialCalls.get(key);
            partialCalls.set(key, {
              order: existing?.order ?? index,
              callId: item.call_id || existing?.callId || "",
              name: item.name || existing?.name || "",
              args:
                typeof item.arguments === "string" && item.arguments
                  ? item.arguments
                  : (existing?.args ?? ""),
            });
          });
          break;
        }
        case "response.failed": {
          const error = event.response?.error;
          throw new Error(
            `模型响应失败：${describeResponsesError(error?.code, error?.message, error?.param)}`,
          );
        }
        case "response.incomplete": {
          const reason = event.response?.incomplete_details?.reason ?? "unknown";
          throw new Error(`模型响应未完成：${reason}`);
        }
        case "error": {
          throw new Error(
            `模型响应失败：${describeResponsesError(event.code, event.message, event.param)}`,
          );
        }
        default:
          break;
      }
    }

    if (!completed) {
      throw new Error("模型响应未完成：流在 response.completed 之前中断");
    }

    const toolCalls: ToolCall[] = [...partialCalls.values()]
      .sort((a, b) => a.order - b.order)
      .map((call, index) => ({
        id: call.callId || `call_${index}`,
        name: call.name,
        arguments: parseArgs(call.args),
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
