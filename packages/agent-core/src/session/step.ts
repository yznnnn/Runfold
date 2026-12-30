import { buildToolImageMessageContent } from "../image.ts";
import type { ModelResponse } from "../llm/types.ts";
import type {
  ChatMessage,
  ImageAttachment,
  TokenUsage,
  ToolCall,
  ToolExecutionResult,
} from "../types.ts";

/** 工具返回的图片分组：按工具调用聚合，用于生成工具图片合成消息 */
interface ToolImageGroup {
  toolName: string;
  path?: string;
  images: ImageAttachment[];
}

/**
 * 一次模型请求周期（step）：累积流式产出的思考与正文，记录本步的工具调用及其结果，
 * 并把它们转成写回会话历史的消息。
 *
 * Step 不读写会话历史、也不发事件：消息写入与事件顺序统一由 Turn 决定，
 * 这样中止回滚时只需要丢弃整个 Step 即可。
 */
export class Step {
  readonly index: number;
  /** 本 step 开始时会话历史的长度；回滚时据此判断该 step 是否被撤销 */
  readonly historyStart: number;

  private reasoning = "";
  private content = "";
  private calls: readonly ToolCall[] = [];
  private usage: TokenUsage | undefined;
  private readonly toolImages: ToolImageGroup[] = [];

  constructor(index: number, historyStart: number) {
    this.index = index;
    this.historyStart = historyStart;
  }

  /** 累积流式思考增量（reasoning_delta 事件由 Turn 转发） */
  appendReasoning(delta: string): void {
    this.reasoning += delta;
  }

  /** 累积流式正文增量（text_delta 事件由 Turn 转发） */
  appendText(delta: string): void {
    this.content += delta;
  }

  /** 记录模型响应的 token 用量（step_usage 事件由 Turn 转发） */
  setUsage(usage: TokenUsage): void {
    this.usage = usage;
  }

  get tokenUsage(): TokenUsage | undefined {
    return this.usage;
  }

  /** 本步模型返回的工具调用（complete 之后有效） */
  get toolCalls(): readonly ToolCall[] {
    return this.calls;
  }

  /**
   * 模型响应到达后定稿本 step：正文与推理优先取响应全文，缺省回退流式累积内容；
   * 返回需要写入会话历史的 assistant 消息。
   */
  complete(response: ModelResponse): ChatMessage {
    const reasoning = this.reasoning || response.reasoning || "";
    this.calls = response.toolCalls;
    return {
      role: "assistant",
      content: response.text || this.content,
      ...(reasoning ? { reasoning } : {}),
      ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
    };
  }

  /** 记录一次工具调用的最终结果，返回要写入会话历史的 tool 消息 */
  recordToolResult(call: ToolCall, result: ToolExecutionResult): ChatMessage {
    if (result.images && result.images.length > 0) {
      this.toolImages.push({
        toolName: call.name,
        ...(typeof call.arguments.path === "string" ? { path: call.arguments.path } : {}),
        images: result.images,
      });
    }
    return {
      role: "tool",
      toolCallId: call.id,
      toolName: call.name,
      content: result.content,
    };
  }

  /**
   * 工具返回图片时的合成 user 消息：OpenAI 兼容协议中 tool 消息只能带文本，
   * 图片统一放到所有 tool 消息之后的一条 user 消息里；没有图片时返回 undefined。
   */
  toolImageMessage(): ChatMessage | undefined {
    if (this.toolImages.length === 0) {
      return undefined;
    }
    return {
      role: "user",
      synthetic: "tool_image",
      content: buildToolImageMessageContent(
        this.toolImages.map((entry) => ({
          toolName: entry.toolName,
          ...(entry.path ? { path: entry.path } : {}),
          imageCount: entry.images.length,
        })),
      ),
      images: this.toolImages.flatMap((entry) => entry.images),
    };
  }
}
