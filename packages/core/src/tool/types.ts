import type { ImageAttachment, ToolSpec } from "@runfold/llm/contract";
import type { InteractionPort, WorkspaceToolEnv } from "../shared/host.ts";
import type { PermissionGate, ToolPermissionMeta } from "../shared/permission.ts";

/** 单次工具调用可见的窄上下文：工作区环境、交互与权限端口由执行管道注入 */
export interface ToolContext {
  /** 工作区与命令执行环境 */
  env: WorkspaceToolEnv;
  /** 用户交互端口（ask_user 等） */
  interaction: InteractionPort;
  /** 权限端口（浏览器会话级审批等工具内二次确认） */
  permissionGate: PermissionGate;
  signal?: AbortSignal;
  /** 本次工具调用的 id，用于需要与界面交互的工具（如 ask_user）关联请求 */
  callId?: string;
  /** 当前对话中用户消息与工具结果出现过的 http/https URL 白名单（web_fetch 等工具按需使用） */
  knownUrls?: readonly string[];
}

export interface ToolExecutionResult {
  ok: boolean;
  content: string;
  images?: ImageAttachment[];
}

export interface ApprovalDescription {
  summary: string;
  preview?: string;
}

export interface ToolDefinition {
  spec: ToolSpec;
  /** 可选：风险分级元数据（未声明时由权限模块按未知工具保守处理） */
  permission?: ToolPermissionMeta;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult>;
  /** 可选：生成审批卡片上的摘要与预览；未提供时循环使用通用兜底文案 */
  describeApproval?(args: Record<string, unknown>): ApprovalDescription;
}
