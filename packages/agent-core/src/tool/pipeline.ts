import type { ToolCall } from "@runfold/llm/contract";
import type { AgentEvent } from "../shared/events.ts";
import { errorMessage, throwIfAborted } from "../shared/errors.ts";
import type { InteractionPort, WorkspaceToolEnv } from "../shared/host.ts";
import type {
  PermissionGate,
  PermissionResolution,
  PermissionSource,
} from "../shared/permission.ts";
import type { ToolSnapshot } from "./registry.ts";
import type { ToolExecutionResult } from "./types.ts";

export interface ToolExecutionContext {
  env: WorkspaceToolEnv;
  interaction: InteractionPort;
  permissionGate: PermissionGate;
  signal?: AbortSignal;
  /** 当前对话中出现过的 URL 白名单，透传给需要校验的工具（如 web_fetch） */
  knownUrls?: readonly string[];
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
 * 3. 中止以 AbortError 抛出，调用方统一回滚当前步骤并发出 aborted；
 * 4. 只从构造时传入的本步工具快照解析工具，不读取实时注册表。
 */
export class ToolExecutor {
  constructor(private readonly tools: ToolSnapshot) {}

  async execute(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolCallOutcome> {
    const { env, interaction, permissionGate, signal, emit } = ctx;
    throwIfAborted(signal);

    const tool = this.tools.get(call.name);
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
      resolution = await permissionGate.authorize(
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
    throwIfAborted(signal);

    let autoPermission: { source: PermissionSource; reason?: string } | undefined;
    if (resolution.decision === "allow") {
      autoPermission = {
        source: resolution.source,
        ...(resolution.reason ? { reason: resolution.reason } : {}),
      };
    } else if (resolution.decision === "ask") {
      const approved = await permissionGate.approve({
        ...permissionRequest,
        ...(resolution.reason ? { reason: resolution.reason } : {}),
      });
      throwIfAborted(signal);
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
        env,
        interaction,
        permissionGate,
        signal,
        callId: call.id,
        ...(ctx.knownUrls ? { knownUrls: ctx.knownUrls } : {}),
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
