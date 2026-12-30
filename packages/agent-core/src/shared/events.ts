import type { ImageAttachment, TokenUsage, ToolCall } from "@runfold/llm/contract";
import type { PermissionSource } from "./permission.ts";

export interface TurnMeta {
  model: string;
  elapsedMs: number;
  /** 本轮结束时的毫秒级 Unix 时间戳 */
  timestamp?: number;
}

/**
 * Turn / Step 事件流：一次 send() 对应一个 turn；assistant_start 开启一个 step，
 * reasoning/text/tool 事件属于当前 step；done/aborted/error 结束当前 turn。
 */
export type AgentEvent =
  | { type: "assistant_start"; step: number }
  | { type: "reasoning_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "step_usage"; usage: TokenUsage }
  | {
      type: "tool_start";
      call: ToolCall;
      /** 自动放行时的判定来源与理由（如 AI 判断允许），供界面标注 */
      permission?: { source: PermissionSource; reason?: string };
    }
  | {
      type: "tool_result";
      callId: string;
      name: string;
      ok: boolean;
      content: string;
      /** 工具返回的图片（如 read_file 读取图片文件） */
      images?: ImageAttachment[];
      /** 本次工具调用的参数；用于持久化未产生 tool_start 的调用（审批被拒绝、未知工具） */
      arguments?: Record<string, unknown>;
    }
  | { type: "done"; finishReason: "completed"; meta?: TurnMeta }
  | { type: "aborted"; meta?: TurnMeta }
  | { type: "error"; message: string; meta?: TurnMeta };
