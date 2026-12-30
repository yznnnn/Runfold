import { buildToolImageMessageContent } from "../image.ts";
import type { ModelResponse } from "@runfold/llm/contract";
import type { SessionStepRecord, SessionToolCallRecord } from "../session-log.ts";
import type {
  ChatMessage,
  ImageAttachment,
  TokenUsage,
  ToolCall,
  ToolExecutionResult,
} from "../types.ts";

/** 单次工具调用在 step 内的状态：开始时间、结束时间与最终结果 */
interface ToolCallState {
  call: ToolCall;
  startedAt?: number;
  endedAt?: number;
  result?: ToolExecutionResult;
}

/**
 * 一次模型请求周期（step）：累积流式产出的思考与正文，记录本步的工具调用及其结果，
 * 并把它们转成写回会话历史的消息与持久化记录。
 *
 * Step 不读写会话历史、也不发事件：消息写入与事件顺序统一由 Turn 决定，
 * 这样中止回滚时只需要丢弃整个 Step 即可。
 */
export class Step {
  readonly index: number;
  /** 本 step 开始时会话历史的长度；回滚时据此判断该 step 是否被撤销 */
  readonly historyStart: number;
  /** step 开始时间（毫秒时间戳），用于持久化耗时统计 */
  readonly startedAt: number;

  private reasoning = "";
  private content = "";
  private finalReasoning: string | undefined;
  private finalContent: string | undefined;
  private calls: readonly ToolCall[] = [];
  private usage: TokenUsage | undefined;
  private generationMs: number | undefined;
  private readonly tools: ToolCallState[] = [];
  private closedAt: number | undefined;
  private interrupted = false;

  constructor(index: number, historyStart: number, startedAt: number = Date.now()) {
    this.index = index;
    this.historyStart = historyStart;
    this.startedAt = startedAt;
  }

  /** 累积流式思考增量（reasoning_delta 事件由 Turn 转发） */
  appendReasoning(delta: string): void {
    this.reasoning += delta;
  }

  /** 累积流式正文增量（text_delta 事件由 Turn 转发） */
  appendText(delta: string): void {
    this.content += delta;
  }

  /** 记录模型响应的 token 用量与模型请求耗时（step_usage 事件由 Turn 转发） */
  setUsage(usage: TokenUsage, at: number = Date.now()): void {
    this.usage = usage;
    this.generationMs = Math.max(0, at - this.startedAt);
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
    const content = response.text || this.content;
    this.finalReasoning = reasoning;
    this.finalContent = content;
    this.calls = response.toolCalls;
    return {
      role: "assistant",
      content,
      ...(reasoning ? { reasoning } : {}),
      ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
    };
  }

  /** 工具开始执行（tool_start 已发出）：记录开始时间，供耗时统计与中断占位使用 */
  markToolStarted(call: ToolCall, at: number = Date.now()): void {
    const existing = this.tools.find((entry) => entry.call.id === call.id);
    if (existing) {
      existing.startedAt = at;
      return;
    }
    this.tools.push({ call, startedAt: at });
  }

  /** 记录一次工具调用的最终结果，返回要写入会话历史的 tool 消息 */
  recordToolResult(call: ToolCall, result: ToolExecutionResult, at: number = Date.now()): ChatMessage {
    const existing = this.tools.find((entry) => entry.call.id === call.id);
    if (existing) {
      existing.result = result;
      existing.endedAt = at;
    } else {
      this.tools.push({ call, result, endedAt: at });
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
    const groups: Array<{ toolName: string; path?: string; images: ImageAttachment[] }> = [];
    for (const entry of this.tools) {
      const images = entry.result?.images;
      if (!images || images.length === 0) {
        continue;
      }
      groups.push({
        toolName: entry.call.name,
        ...(typeof entry.call.arguments.path === "string"
          ? { path: entry.call.arguments.path }
          : {}),
        images,
      });
    }
    if (groups.length === 0) {
      return undefined;
    }
    return {
      role: "user",
      synthetic: "tool_image",
      content: buildToolImageMessageContent(
        groups.map((group) => ({
          toolName: group.toolName,
          ...(group.path ? { path: group.path } : {}),
          imageCount: group.images.length,
        })),
      ),
      images: groups.flatMap((group) => group.images),
    };
  }

  /** 结束本 step：记录结束时间与是否中断（被中止或出错的 step 在重放时会被跳过） */
  close(interrupted: boolean, at: number = Date.now()): void {
    this.closedAt = at;
    this.interrupted = interrupted;
  }

  /**
   * 生成持久化的 step 记录；没有任何思考、正文与工具调用的空 step 返回 undefined（不落盘）。
   * 正文与思考优先取 complete() 定稿内容，保证落盘内容与写入模型上下文的一致。
   */
  toRecord(turnId: string): SessionStepRecord | undefined {
    const reasoning = this.finalReasoning ?? this.reasoning;
    const content = this.finalContent ?? this.content;
    const toolCalls = this.toolCallRecords();
    if (!reasoning && !content && toolCalls.length === 0) {
      return undefined;
    }
    return {
      type: "step",
      turnId,
      index: this.index,
      startedAt: this.startedAt,
      endedAt: this.closedAt ?? Date.now(),
      ...(reasoning ? { reasoning } : {}),
      ...(content ? { content } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.generationMs !== undefined ? { generationMs: this.generationMs } : {}),
      ...(this.interrupted ? { interrupted: true } : {}),
    };
  }

  /** 工具调用记录：未返回结果的调用按中断与否给出占位结果 */
  private toolCallRecords(): SessionToolCallRecord[] {
    const endedAt = this.closedAt ?? Date.now();
    return this.tools.map((entry) => {
      const result = entry.result;
      return {
        id: entry.call.id,
        name: entry.call.name,
        arguments: entry.call.arguments,
        status: result?.ok ? "done" : "error",
        result:
          result?.content ??
          JSON.stringify({ error: this.interrupted ? "已中止" : "工具未返回结果" }),
        ...(result?.images && result.images.length > 0 ? { images: result.images } : {}),
        ...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
        endedAt: entry.endedAt ?? endedAt,
      };
    });
  }
}
