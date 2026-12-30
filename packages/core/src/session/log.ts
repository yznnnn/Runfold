import type { TurnMeta } from "../shared/events.ts";
import type { ImageAttachment, TokenUsage } from "../shared/model.ts";
import type { ChatContextItem } from "./input.ts";

export const SESSION_SCHEMA_VERSION = 2;

export interface SessionHeaderRecord {
  type: "session";
  schemaVersion: number;
  id: string;
  workspaceRoot: string;
  createdAt: number;
}

export interface PersistedUserImage {
  name?: string;
  asset: string;
  /** 归一化后的像素尺寸（可选，旧日志无此字段） */
  width?: number;
  height?: number;
}

export interface SessionUserRecord {
  type: "user";
  turnId: string;
  ts: number;
  content: string;
  images?: PersistedUserImage[];
  /** 用户通过右键菜单/快捷键附加的文件或选区引用 */
  contexts?: ChatContextItem[];
}

export interface SessionToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: "done" | "error";
  result: string;
  /** 工具返回的图片（如 read_file 读取图片文件）；日志解析阶段暂存资产引用，读取会话时还原为 data URL */
  images?: ImageAttachment[];
  startedAt?: number;
  endedAt?: number;
}

export interface SessionStepRecord {
  type: "step";
  turnId: string;
  index: number;
  startedAt: number;
  endedAt: number;
  reasoning?: string;
  content?: string;
  /**
   * 仅用于内存与回放聚合：v2 起工具调用单独落盘为 tool_call 记录，读取时合并回本字段；
   * 旧版（schemaVersion 1）日志可能内联保存。
   */
  toolCalls?: SessionToolCallRecord[];
  usage?: TokenUsage;
  /** 模型请求耗时（毫秒，不含工具执行时间），用于统计输出 token 速度 */
  generationMs?: number;
  interrupted?: boolean;
}

/** 独立落盘的工具调用记录（v2）：一次调用一行，result 为结构化对象而非转义字符串 */
export interface SessionToolCallLogRecord {
  type: "tool_call";
  turnId: string;
  stepIndex: number;
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: "done" | "error";
  result: unknown;
  images?: PersistedUserImage[];
  startedAt?: number;
  endedAt?: number;
}

export type TurnFinishReason = "completed" | "aborted" | "error";

export interface SessionTurnEndRecord {
  type: "turn_end";
  turnId: string;
  ts: number;
  finishReason: TurnFinishReason;
  error?: string;
  meta?: TurnMeta;
}

export type SessionLogRecord =
  | SessionHeaderRecord
  | SessionUserRecord
  | SessionStepRecord
  | SessionToolCallLogRecord
  | SessionTurnEndRecord;

/** 读取后的事件视图：tool_call 已合并进所属 Step 的 toolCalls */
export type SessionEventRecord = SessionUserRecord | SessionStepRecord | SessionTurnEndRecord;

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  stepCount: number;
}

export interface SessionIndex {
  schemaVersion: number;
  workspaceRoot: string;
  activeSessionId: string | null;
  sessions: SessionSummary[];
}

/** 下发给 Webview 的用户消息记录：图片已还原为 data URL */
export interface SessionReplayUserRecord {
  type: "user";
  turnId: string;
  ts: number;
  content: string;
  images?: ImageAttachment[];
  contexts?: ChatContextItem[];
}

export type SessionReplayEvent =
  | SessionReplayUserRecord
  | SessionStepRecord
  | SessionTurnEndRecord;
