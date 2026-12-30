import type { ToolRegistry } from "./tool-registry.ts";
import type {
  AgentEvent,
  AgentHost,
  ChatMessage,
  PermissionResolution,
  PermissionSource,
  ToolCall,
  ToolExecutionResult,
} from "./types.ts";

/** 连续出现相同工具调用且返回完全相同结果达到该次数时判定为死循环，停止本轮 */
export const MAX_REPEATED_TOOL_CALLS = 3;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 中止信号触发时抛出；由调用方统一按 aborted 收尾并回滚当前步骤 */
export function abortError(): Error {
  const error = new Error("已中止");
  error.name = "AbortError";
  return error;
}

/** 中止检查：统一收口，避免每个等待点各写一份回滚 + 事件发射 */
function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortError();
  }
}

export interface ToolExecutionContext {
  host: AgentHost;
  signal?: AbortSignal;
  /** 会话历史（实时引用），供工具按需读取上下文（web_fetch 用它校验 URL 白名单） */
  messages: readonly ChatMessage[];
  /** 事件出口：工具管道只负责发 tool_start / tool_result，终止与回滚由调用方处理 */
  emit: (event: AgentEvent) => void;
  /** 工具即将执行（tool_start 已发出）时回调，供调用方记录工具调用的开始时间 */
  onToolStart?: (call: ToolCall) => void;
}

/** 一次工具调用的最终产物：结果已通过 tool_result 事件下发，调用方负责写回会话历史 */
export interface ToolCallOutcome {
  call: ToolCall;
  result: ToolExecutionResult;
}

/**
 * 工具调用管道：未知工具兜底 → 审批（authorize / approve）→ 执行 → 异常兜底 → 事件下发。
 *
 * 约定：
 * 1. 未执行的调用（未知工具、权限拒绝、用户拒绝、判定失败）也产出一条 ok:false 的结果，
 *    让模型能在下一个 step 继续处理；
 * 2. `tool_start` 只在真正要执行工具时发出，自动放行时附带判定来源与理由；
 * 3. 中止以 AbortError 抛出，调用方统一回滚当前步骤并发出 aborted。
 */
export class ToolExecutor {
  constructor(private readonly registry: ToolRegistry) {}

  async execute(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolCallOutcome> {
    const { host, signal, emit } = ctx;
    checkAborted(signal);

    const tool = this.registry.get(call.name);
    if (!tool) {
      return this.report(call, ctx, {
        ok: false,
        content: JSON.stringify({ error: `未知工具：${call.name}` }),
      });
    }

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
      resolution = await host.authorize(permissionRequest, signal ? { signal } : undefined);
    } catch (error) {
      resolution = {
        decision: "deny",
        source: "fallback",
        reason: `权限判定失败：${errorMessage(error)}`,
      };
    }
    checkAborted(signal);

    let autoPermission: { source: PermissionSource; reason?: string } | undefined;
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
      checkAborted(signal);
      if (!approved) {
        return this.report(call, ctx, {
          ok: false,
          content: JSON.stringify({ error: "用户拒绝了此操作。" }),
        });
      }
    } else {
      return this.report(call, ctx, {
        ok: false,
        content: JSON.stringify({
          error: "权限策略拒绝了此操作。",
          ...(resolution.reason ? { reason: resolution.reason } : {}),
        }),
      });
    }

    emit({
      type: "tool_start",
      call,
      ...(autoPermission ? { permission: autoPermission } : {}),
    });
    ctx.onToolStart?.(call);
    let result: ToolExecutionResult;
    try {
      result = await tool.execute(call.arguments, {
        host,
        signal,
        messages: ctx.messages,
        callId: call.id,
      });
    } catch (error) {
      result = { ok: false, content: JSON.stringify({ error: errorMessage(error) }) };
    }
    return this.report(call, ctx, result);
  }

  /** 统一下发 tool_result 事件并归一化结果（空图片数组视为未返回图片） */
  private report(
    call: ToolCall,
    ctx: ToolExecutionContext,
    result: ToolExecutionResult,
  ): ToolCallOutcome {
    const images = result.images && result.images.length > 0 ? result.images : undefined;
    ctx.emit({
      type: "tool_result",
      callId: call.id,
      name: call.name,
      ok: result.ok,
      content: result.content,
      ...(images ? { images } : {}),
      arguments: call.arguments,
    });
    return {
      call,
      result: images ? { ...result, images } : { ok: result.ok, content: result.content },
    };
  }
}

/**
 * 重复调用保护：连续出现相同工具调用（名称 + 参数）且返回完全相同结果达到阈值时判定为死循环。
 * 由调用方在每次工具调用产出结果后记录，并在一个 step 的工具全部执行完后检查。
 */
export class RepeatGuard {
  private signature = "";
  private result = "";
  private toolName = "";
  private count = 0;

  constructor(private readonly threshold: number = MAX_REPEATED_TOOL_CALLS) {}

  record(call: ToolCall, content: string): void {
    const signature = `${call.name}:${JSON.stringify(call.arguments ?? {})}`;
    if (signature === this.signature && content === this.result) {
      this.count += 1;
      return;
    }
    this.signature = signature;
    this.result = content;
    this.toolName = call.name;
    this.count = 1;
  }

  /** 连续相同调用（参数与结果都相同）是否已达到熔断阈值 */
  get tripped(): boolean {
    return this.count >= this.threshold;
  }

  /** 熔断时展示给用户的说明 */
  describeLoop(): string {
    return (
      `检测到模型连续 ${this.count} 次以相同参数调用工具 ${this.toolName} 且返回相同结果，` +
      "已停止本轮以避免死循环。"
    );
  }
}
