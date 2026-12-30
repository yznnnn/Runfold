import type {
  AgentEvent,
  ApprovalRequest,
  ChatContextItem,
  ImageAttachment,
  PermissionSource,
  SessionReplayEvent,
  TokenUsage,
  TurnMeta,
} from "@runfold/agent-core";

export interface UiToolCall {
  callId: string;
  name: string;
  argsText: string;
  status: "running" | "done" | "error";
  result?: string;
  images?: ImageAttachment[];
  /** 自动放行时的判定来源与理由（例如 AI 判断允许） */
  permission?: { source: PermissionSource; reason?: string };
  startedAt?: number;
  endedAt?: number;
}

export interface UiUserMessage {
  id: string;
  role: "user";
  content: string;
  /** 提交标识：与宿主的 prompt_rejected 回执对应，用于撤销被拒绝的乐观消息 */
  requestId?: string;
  images?: ImageAttachment[];
  contexts?: ChatContextItem[];
  timestamp?: number;
}

/** 一个 step 内的内容块：思考、正文、工具调用 */
export interface UiAssistantStep {
  reasoning: string;
  content: string;
  toolCalls: UiToolCall[];
  usage?: TokenUsage;
  /** 模型请求耗时（毫秒，不含工具执行时间），用于计算输出 token 速度 */
  generationMs?: number;
  startedAt?: number;
  endedAt?: number;
}

/** 一个 turn 对应一条助手消息，内部聚合多个 step */
export interface UiAssistantMessage {
  id: string;
  role: "assistant";
  steps: UiAssistantStep[];
  streaming: boolean;
  error?: string;
  meta?: TurnMeta;
}

export function emptyStep(startedAt?: number): UiAssistantStep {
  return {
    reasoning: "",
    content: "",
    toolCalls: [],
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

export type UiMessage = UiUserMessage | UiAssistantMessage;

export interface UiState {
  seq: number;
  messages: UiMessage[];
  activeAssistantId: string | null;
  pendingApprovals: ApprovalRequest[];
  busy: boolean;
}

export type Action =
  | {
      type: "local_submit";
      requestId?: string;
      text: string;
      images?: ImageAttachment[];
      contexts?: ChatContextItem[];
      timestamp: number;
    }
  | { type: "prompt_rejected"; requestId: string }
  | { type: "local_reset" }
  | { type: "load_session"; events: SessionReplayEvent[] }
  | { type: "sync_busy"; busy: boolean }
  | { type: "agent_event"; event: AgentEvent }
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; approved: boolean };

export const INITIAL_STATE: UiState = {
  seq: 0,
  messages: [],
  activeAssistantId: null,
  pendingApprovals: [],
  busy: false,
};
