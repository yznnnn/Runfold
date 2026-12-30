import type { ModelClient, ModelResponse, TokenUsage, ToolCall } from "@runfold/llm/contract";
import type { ContextStats } from "../context/manager.ts";
import type { AgentEvent } from "../shared/events.ts";
import { errorMessage, isAbortError, throwIfAborted } from "../shared/errors.ts";
import type { InteractionPort, WorkspaceToolEnv } from "../shared/host.ts";
import type { PermissionGate } from "../shared/permission.ts";
import type { ChatMessage } from "../shared/messages.ts";
import type { ImageAttachment } from "../shared/model.ts";
import { collectKnownHttpUrls } from "../shared/urls.ts";
import { ToolExecutor } from "../tool/pipeline.ts";
import type { ToolSnapshot } from "../tool/registry.ts";
import type { ToolExecutionResult } from "../tool/types.ts";
import { buildStepMessages, type StepToolOutcome } from "./history.ts";

/** 单次工具调用在 step 内的状态：开始时间、结束时间与最终结果 */
interface ToolCallState {
  call: ToolCall;
  startedAt?: number;
  endedAt?: number;
  result?: ToolExecutionResult;
}

export interface StepRequestSnapshot {
  /** 本步冻结的请求消息（含系统提示词与上下文裁剪结果） */
  messages: ChatMessage[];
  stats: ContextStats;
}

export type StepOutcome = "completed" | "tool_calls" | "aborted" | "failed";

/** 执行一步所需的冻结快照与窄端口 */
export interface StepRunParams {
  model: ModelClient;
  request: StepRequestSnapshot;
  /** 本步冻结的工具快照：模型广告的 specs 与执行解析共用同一份 */
  tools: ToolSnapshot;
  permissionGate: PermissionGate;
  interaction: InteractionPort;
  toolEnv: WorkspaceToolEnv;
  /** 本步开始时会话历史快照（不含系统提示词与当前 step 产出） */
  history: readonly ChatMessage[];
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  onUsage?: (usage: TokenUsage, rawEstimatedTokens: number) => void;
  onToolResult?: (call: ToolCall, result: ToolExecutionResult) => void;
}

export interface StepRunResult {
  outcome: StepOutcome;
  /** 本步产出、可原子提交到会话历史的消息；中止或失败时为空 */
  messages: ChatMessage[];
  error?: string;
}

export interface StepToolCallSnapshot {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: "done" | "error";
  result: string;
  images?: ImageAttachment[];
  startedAt?: number;
  endedAt: number;
}

/** Step 的内存快照：持久化格式由运行层决定，内核不感知落盘 schema */
export interface StepSnapshot {
  index: number;
  startedAt: number;
  endedAt: number;
  reasoning: string;
  content: string;
  toolCalls: StepToolCallSnapshot[];
  usage?: TokenUsage;
  generationMs?: number;
  interrupted: boolean;
}

/**
 * 最小执行单元（step）：一次「投影上下文 → 采样模型 → 执行本步工具」。
 *
 * Step 自己完成模型请求、流式累积、工具执行与消息构建，产出可原子提交的消息序列；
 * 消息写入、循环推进、回滚与终止由 Turn 决定，因此中止或失败时整步丢弃即可，
 * 不需要靠下标回滚半截写入的历史。
 */
export class Step {
  readonly index: number;
  /** 本 step 开始时会话历史的长度（仅作观测与兼容保留） */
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

  /**
   * 执行本步：采样模型 → 累积流式输出 → 执行工具 → 生成待提交消息。
   * 中止与异常都在这里收口为 outcome，Turn 只负责提交或丢弃整步。
   */
  async run(params: StepRunParams): Promise<StepRunResult> {
    const { model, request, tools, history, signal, onEvent } = params;
    try {
      throwIfAborted(signal);
      const response = await model.complete(request.messages, tools.specs, {
        signal,
        onReasoningDelta: (delta) => {
          this.appendReasoning(delta);
          onEvent({ type: "reasoning_delta", delta });
        },
        onTextDelta: (delta) => {
          this.appendText(delta);
          onEvent({ type: "text_delta", delta });
        },
      });

      if (response.usage) {
        params.onUsage?.(response.usage, request.stats.rawEstimatedTokens);
        this.setUsage(response.usage);
        onEvent({ type: "step_usage", usage: response.usage });
      }

      throwIfAborted(signal);

      const assistant = this.complete(response);
      if (this.calls.length === 0) {
        return { outcome: "completed", messages: [assistant] };
      }

      const working: ChatMessage[] = [...history, assistant];
      const executor = new ToolExecutor(tools);
      for (const call of this.calls) {
        const { result } = await executor.execute(call, {
          env: params.toolEnv,
          interaction: params.interaction,
          permissionGate: params.permissionGate,
          signal,
          knownUrls: collectKnownHttpUrls(working),
          emit: onEvent,
          onToolStart: (started) => this.markToolStarted(started),
        });
        working.push(this.recordToolResult(call, result));
        params.onToolResult?.(call, result);
      }

      return {
        outcome: "tool_calls",
        messages: buildStepMessages({
          content: this.finalContent ?? this.content,
          reasoning: this.finalReasoning ?? this.reasoning,
          toolCalls: this.calls,
          outcomes: this.outcomes(),
        }),
      };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        return { outcome: "aborted", messages: [] };
      }
      return { outcome: "failed", messages: [], error: errorMessage(error) };
    }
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

  /** 结束本 step：记录结束时间与是否中断（被中止或出错的 step 在重放时会被跳过） */
  close(interrupted: boolean, at: number = Date.now()): void {
    this.closedAt = at;
    this.interrupted = interrupted;
  }

  /**
   * 生成内存快照供运行层持久化；没有任何思考、正文与工具调用的空 step 返回 undefined。
   * 正文与思考优先取 complete() 定稿内容，保证落盘内容与写入模型上下文的一致。
   */
  snapshot(): StepSnapshot | undefined {
    const reasoning = this.finalReasoning ?? this.reasoning;
    const content = this.finalContent ?? this.content;
    const toolCalls = this.toolCallSnapshots();
    if (!reasoning && !content && toolCalls.length === 0) {
      return undefined;
    }
    return {
      index: this.index,
      startedAt: this.startedAt,
      endedAt: this.closedAt ?? Date.now(),
      reasoning,
      content,
      toolCalls,
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.generationMs !== undefined ? { generationMs: this.generationMs } : {}),
      interrupted: this.interrupted,
    };
  }

  /** 本步工具调用与结果的快照：未返回结果的调用按中断与否给出占位结果 */
  private toolCallSnapshots(): StepToolCallSnapshot[] {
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

  /** 已完成的工具结果列表（供构建待提交消息） */
  private outcomes(): StepToolOutcome[] {
    return this.tools
      .filter((entry): entry is ToolCallState & { result: ToolExecutionResult } =>
        Boolean(entry.result),
      )
      .map((entry) => ({ call: entry.call, result: entry.result }));
  }
}
