import { buildRequestMessages, DEFAULT_MAX_CONTEXT_IMAGES } from "./context-window.ts";
import { buildToolImageMessageContent } from "./image.ts";
import type { ModelClient } from "./llm/types.ts";
import type {
  AgentEvent,
  AgentHost,
  ChatMessage,
  ImageAttachment,
  ToolDefinition,
} from "./types.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./system-prompt.ts";

export interface AgentSessionOptions {
  tools: ToolDefinition[];
  systemPrompt?: string;
  maxSteps?: number;
  /** 当前模型是否支持图片输入，默认 true；关闭时请求中图片会被替换为文本占位 */
  supportsVision?: boolean;
  /** 回传给模型的历史图片上限，默认 4 张 */
  maxContextImages?: number;
}

export interface SendParams {
  host: AgentHost;
  model: ModelClient;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export class AgentSession {
  readonly messages: ChatMessage[];
  private systemPrompt: string;
  private tools: ToolDefinition[];
  private toolMap: Map<string, ToolDefinition>;
  private readonly maxSteps: number;
  private supportsVision: boolean;
  private readonly maxContextImages: number;

  constructor(options: AgentSessionOptions) {
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.messages = [{ role: "system", content: this.systemPrompt }];
    this.tools = options.tools;
    this.toolMap = new Map(options.tools.map((tool) => [tool.spec.name, tool]));
    this.maxSteps = options.maxSteps ?? 12;
    this.supportsVision = options.supportsVision ?? true;
    this.maxContextImages = Math.max(
      0,
      Math.floor(options.maxContextImages ?? DEFAULT_MAX_CONTEXT_IMAGES),
    );
  }

  /** 按当前配置的模型能力决定请求中是否携带图片 */
  setSupportsVision(enabled: boolean): void {
    this.supportsVision = enabled;
  }

  reset(): void {
    this.messages.length = 0;
    this.messages.push({ role: "system", content: this.systemPrompt });
  }

  /** 用持久化的历史消息恢复会话上下文；系统提示词始终使用当前生成版本并放在首位 */
  hydrate(history: ChatMessage[]): void {
    this.messages.length = 0;
    this.messages.push({ role: "system", content: this.systemPrompt });
    for (const message of history) {
      if (message.role === "system") {
        continue;
      }
      this.messages.push({
        ...message,
        ...(message.images && message.images.length > 0
          ? { images: [...message.images] }
          : {}),
        ...(message.toolCalls && message.toolCalls.length > 0
          ? { toolCalls: [...message.toolCalls] }
          : {}),
      });
    }
  }

  /** 按配置动态更新可用工具（例如开启或关闭联网搜索） */
  setTools(tools: ToolDefinition[]): void {
    this.tools = tools;
    this.toolMap = new Map(tools.map((tool) => [tool.spec.name, tool]));
  }

  /** 外部能力或运行环境变化时同步系统提示词 */
  setSystemPrompt(prompt: string): void {
    this.systemPrompt = prompt;
    const first = this.messages[0];
    if (first?.role === "system") {
      first.content = prompt;
    } else {
      this.messages.unshift({ role: "system", content: prompt });
    }
  }

  async send(
    userInput: string,
    params: SendParams,
    images?: ImageAttachment[],
  ): Promise<void> {
    const { host, model, signal, onEvent } = params;
    this.messages.push({
      role: "user",
      content: userInput,
      ...(images && images.length > 0 ? { images } : {}),
    });
    const specs = this.tools.map((tool) => tool.spec);

    try {
      for (let step = 0; step < this.maxSteps; step++) {
        if (signal?.aborted) {
          onEvent({ type: "aborted" });
          return;
        }

        onEvent({ type: "assistant_start", step });

        let streamedText = "";
        let streamedReasoning = "";
        const requestMessages = buildRequestMessages(this.messages, {
          supportsVision: this.supportsVision,
          maxContextImages: this.maxContextImages,
        });
        const response = await model.complete(requestMessages, specs, {
          signal,
          onReasoningDelta: (delta) => {
            streamedReasoning += delta;
            onEvent({ type: "reasoning_delta", delta });
          },
          onTextDelta: (delta) => {
            streamedText += delta;
            onEvent({ type: "text_delta", delta });
          },
        });

        if (response.usage) {
          onEvent({ type: "step_usage", usage: response.usage });
        }

        if (signal?.aborted) {
          onEvent({ type: "aborted" });
          return;
        }

        const reasoning = streamedReasoning || response.reasoning || "";
        const assistantMessage: ChatMessage = {
          role: "assistant",
          content: response.text || streamedText,
          ...(reasoning ? { reasoning } : {}),
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
        };
        this.messages.push(assistantMessage);

        if (response.toolCalls.length === 0) {
          onEvent({ type: "done", finishReason: "completed" });
          return;
        }

        const toolImageEntries: Array<{
          toolName: string;
          path?: string;
          images: ImageAttachment[];
        }> = [];

        for (const call of response.toolCalls) {
          if (signal?.aborted) {
            onEvent({ type: "aborted" });
            return;
          }

          const tool = this.toolMap.get(call.name);
          let result: { ok: boolean; content: string; images?: ImageAttachment[] };

          if (!tool) {
            result = {
              ok: false,
              content: JSON.stringify({ error: `未知工具：${call.name}` }),
            };
          } else {
            if (tool.spec.requiresApproval) {
              const described = tool.describeApproval?.(call.arguments);
              const approved = await host.approve({
                id: call.id,
                toolName: call.name,
                arguments: call.arguments,
                summary: described?.summary ?? `调用工具 ${call.name}`,
                ...(described?.preview !== undefined ? { preview: described.preview } : {}),
              });
              if (signal?.aborted) {
                onEvent({ type: "aborted" });
                return;
              }
              if (!approved) {
                result = {
                  ok: false,
                  content: JSON.stringify({ error: "用户拒绝了此操作。" }),
                };
                onEvent({
                  type: "tool_result",
                  callId: call.id,
                  name: call.name,
                  ok: false,
                  content: result.content,
                  arguments: call.arguments,
                });
                this.messages.push({
                  role: "tool",
                  toolCallId: call.id,
                  toolName: call.name,
                  content: result.content,
                });
                continue;
              }
            }

            onEvent({ type: "tool_start", call });
            try {
              result = await tool.execute(call.arguments, {
                host,
                signal,
                messages: this.messages,
                callId: call.id,
              });
            } catch (error) {
              result = {
                ok: false,
                content: JSON.stringify({ error: errorMessage(error) }),
              };
            }
          }

          const resultImages = result.images && result.images.length > 0 ? result.images : undefined;
          onEvent({
            type: "tool_result",
            callId: call.id,
            name: call.name,
            ok: result.ok,
            content: result.content,
            ...(resultImages ? { images: resultImages } : {}),
            arguments: call.arguments,
          });
          this.messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: result.content,
          });
          if (resultImages) {
            toolImageEntries.push({
              toolName: call.name,
              ...(typeof call.arguments.path === "string" ? { path: call.arguments.path } : {}),
              images: resultImages,
            });
          }
        }

        // OpenAI 兼容协议中 tool 消息只能带文本，工具返回的图片放到所有 tool 消息之后的一条 user 消息里
        if (toolImageEntries.length > 0) {
          this.messages.push({
            role: "user",
            content: buildToolImageMessageContent(
              toolImageEntries.map((entry) => ({
                toolName: entry.toolName,
                ...(entry.path ? { path: entry.path } : {}),
                imageCount: entry.images.length,
              })),
            ),
            images: toolImageEntries.flatMap((entry) => entry.images),
          });
        }
      }

      onEvent({ type: "done", finishReason: "max_steps" });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        onEvent({ type: "aborted" });
        return;
      }
      onEvent({ type: "error", message: errorMessage(error) });
    }
  }
}
