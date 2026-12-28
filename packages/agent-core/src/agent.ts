import { ContextManager, DEFAULT_MAX_CONTEXT_IMAGES, type ContextStats } from "./context/index.ts";
import { buildToolImageMessageContent } from "./image.ts";
import type { ModelClient } from "./llm/types.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./system-prompt.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import type {
  AgentEvent,
  AgentHost,
  ChatMessage,
  ImageAttachment,
  PermissionResolution,
  PermissionSource,
} from "./types.ts";

export interface AgentSessionOptions {
  toolRegistry: ToolRegistry;
  systemPrompt?: string;
  /** 当前模型是否支持图片输入，默认 true；关闭时请求中图片会被替换为文本占位 */
  supportsVision?: boolean;
  /** 回传给模型的历史图片上限，默认 4 张 */
  maxContextImages?: number;
  /** 模型上下文窗口大小（tokens），默认 128000，用于上下文预算与历史裁剪 */
  contextWindow?: number;
  /** 为模型输出预留的 tokens，默认 8192 */
  maxOutputTokens?: number;
}

export interface SendParams {
  host: AgentHost;
  model: ModelClient;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

/** 连续出现相同工具调用且返回完全相同结果达到该次数时判定为死循环，停止本轮 */
const MAX_REPEATED_TOOL_CALLS = 3;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export class AgentSession {
  readonly messages: ChatMessage[];
  private systemPrompt: string;
  private readonly toolRegistry: ToolRegistry;
  private readonly contextManager: ContextManager;

  constructor(options: AgentSessionOptions) {
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.messages = [{ role: "system", content: this.systemPrompt }];
    this.toolRegistry = options.toolRegistry;
    this.contextManager = new ContextManager({
      ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
      ...(options.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.maxOutputTokens }
        : {}),
      supportsVision: options.supportsVision ?? true,
      maxContextImages: options.maxContextImages ?? DEFAULT_MAX_CONTEXT_IMAGES,
    });
  }

  /** 按当前配置的模型能力决定请求中是否携带图片 */
  setSupportsVision(enabled: boolean): void {
    this.contextManager.setSupportsVision(enabled);
  }

  /** 模型配置变化时同步上下文预算窗口 */
  setContextWindow(tokens: number): void {
    this.contextManager.setContextWindow(tokens);
  }

  /** 模型配置变化时同步输出预留 tokens；未配置时回退默认值 */
  setMaxOutputTokens(tokens: number | undefined): void {
    this.contextManager.setMaxOutputTokens(tokens);
  }

  reset(): void {
    this.messages.length = 0;
    this.messages.push({ role: "system", content: this.systemPrompt });
  }

  /** 估算当前完整历史在当前模型配置下的上下文占用；只做投影，不修改会话历史 */
  getContextStats(): ContextStats {
    const specs = this.toolRegistry.list().map((tool) => tool.spec);
    return this.contextManager.buildRequest(this.messages, specs).stats;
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

    let lastToolCallSignature = "";
    let lastToolCallResult = "";
    let lastToolCallName = "";
    let repeatedToolCalls = 0;
    const trackRepeat = (
      call: { name: string; arguments: Record<string, unknown> },
      content: string,
    ): void => {
      const signature = `${call.name}:${JSON.stringify(call.arguments ?? {})}`;
      if (signature === lastToolCallSignature && content === lastToolCallResult) {
        repeatedToolCalls += 1;
        return;
      }
      lastToolCallSignature = signature;
      lastToolCallResult = content;
      lastToolCallName = call.name;
      repeatedToolCalls = 1;
    };

    // 当前步骤在 this.messages 中的起始位置；中止或异常时回滚整步，
    // 因为记录器会把未完成的步骤标记为 interrupted 并在重放时跳过，内存上下文需保持一致
    let stepStart = -1;
    const rollbackStep = (): void => {
      if (stepStart >= 0) {
        this.messages.length = stepStart;
        stepStart = -1;
      }
    };

    try {
      for (let step = 0; ; step++) {
        if (signal?.aborted) {
          rollbackStep();
          onEvent({ type: "aborted" });
          return;
        }

        onEvent({ type: "assistant_start", step });
        stepStart = this.messages.length;

        const specs = this.toolRegistry.list().map((tool) => tool.spec);
        let streamedText = "";
        let streamedReasoning = "";
        const request = this.contextManager.buildRequest(this.messages, specs);
        if (
          request.stats.droppedMessages > 0 ||
          request.stats.prunedToolResults > 0 ||
          request.stats.overBudget
        ) {
          host.log?.(
            `[context] step=${step} tokens=${request.stats.estimatedTokens}/${request.stats.inputBudgetTokens} ` +
              `messages=${request.stats.requestMessages}/${request.stats.totalMessages} ` +
              `droppedTurns=${request.stats.droppedTurns} droppedMessages=${request.stats.droppedMessages} ` +
              `prunedTools=${request.stats.prunedToolResults} omittedImages=${request.stats.omittedImages} ` +
              `calibration=${request.stats.calibration.toFixed(2)}` +
              (request.stats.overBudget ? " overBudget=true" : ""),
          );
        }
        const response = await model.complete(request.messages, specs, {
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
          this.contextManager.recordUsage(
            response.usage.promptTokens,
            request.stats.rawEstimatedTokens,
          );
          onEvent({ type: "step_usage", usage: response.usage });
        }

        if (signal?.aborted) {
          rollbackStep();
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
            rollbackStep();
            onEvent({ type: "aborted" });
            return;
          }

          const tool = this.toolRegistry.get(call.name);
          let result: { ok: boolean; content: string; images?: ImageAttachment[] };
          let autoPermission: { source: PermissionSource; reason?: string } | undefined;

          /** 未执行的调用（未知工具、权限拒绝、用户拒绝、判定失败）统一回传工具结果 */
          const skipTool = (errorContent: string): void => {
            onEvent({
              type: "tool_result",
              callId: call.id,
              name: call.name,
              ok: false,
              content: errorContent,
              arguments: call.arguments,
            });
            this.messages.push({
              role: "tool",
              toolCallId: call.id,
              toolName: call.name,
              content: errorContent,
            });
            trackRepeat(call, errorContent);
          };

          if (!tool) {
            result = {
              ok: false,
              content: JSON.stringify({ error: `未知工具：${call.name}` }),
            };
          } else {
            const described = tool.describeApproval?.(call.arguments);
            const permissionRequest = {
              id: call.id,
              toolName: call.name,
              arguments: call.arguments,
              summary: described?.summary ?? `调用工具 ${call.name}`,
              ...(described?.preview !== undefined ? { preview: described.preview } : {}),
            };
            let resolution: PermissionResolution;
            try {
              resolution = await host.authorize(
                permissionRequest,
                signal ? { signal } : undefined,
              );
            } catch (error) {
              resolution = {
                decision: "deny",
                source: "fallback",
                reason: `权限判定失败：${errorMessage(error)}`,
              };
            }
            if (signal?.aborted) {
              rollbackStep();
              onEvent({ type: "aborted" });
              return;
            }

            if (resolution.decision === "allow") {
              autoPermission = {
                source: resolution.source,
                ...(resolution.reason ? { reason: resolution.reason } : {}),
              };
            } else if (resolution.decision === "ask") {
              const approved = await host.approve({
                ...permissionRequest,
                ...(resolution.reason ? { reason: resolution.reason } : {}),
              });
              if (signal?.aborted) {
                rollbackStep();
                onEvent({ type: "aborted" });
                return;
              }
              if (!approved) {
                skipTool(JSON.stringify({ error: "用户拒绝了此操作。" }));
                continue;
              }
            } else {
              skipTool(
                JSON.stringify({
                  error: "权限策略拒绝了此操作。",
                  ...(resolution.reason ? { reason: resolution.reason } : {}),
                }),
              );
              continue;
            }

            onEvent({
              type: "tool_start",
              call,
              ...(autoPermission ? { permission: autoPermission } : {}),
            });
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
          trackRepeat(call, result.content);
        }

        // OpenAI 兼容协议中 tool 消息只能带文本，工具返回的图片放到所有 tool 消息之后的一条 user 消息里
        if (toolImageEntries.length > 0) {
          this.messages.push({
            role: "user",
            synthetic: "tool_image",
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

        if (repeatedToolCalls >= MAX_REPEATED_TOOL_CALLS) {
          rollbackStep();
          onEvent({
            type: "error",
            message:
              `检测到模型连续 ${repeatedToolCalls} 次以相同参数调用工具 ${lastToolCallName} 且返回相同结果，` +
              "已停止本轮以避免死循环。",
          });
          return;
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        rollbackStep();
        onEvent({ type: "aborted" });
        return;
      }
      rollbackStep();
      onEvent({ type: "error", message: errorMessage(error) });
    }
  }
}
