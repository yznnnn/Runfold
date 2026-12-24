import type { ImageAttachment, TokenUsage, TurnMeta } from "./types";

export const SESSION_SCHEMA_VERSION = 1;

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
}

export interface SessionUserRecord {
  type: "user";
  turnId: string;
  ts: number;
  content: string;
  images?: PersistedUserImage[];
}

export interface SessionToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: "done" | "error";
  result: string;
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
  toolCalls?: SessionToolCallRecord[];
  usage?: TokenUsage;
  /** 模型请求耗时（毫秒，不含工具执行时间），用于统计输出 token 速度 */
  generationMs?: number;
  interrupted?: boolean;
}

export type TurnFinishReason = "completed" | "max_steps" | "aborted" | "error";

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
  | SessionTurnEndRecord;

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
}

export type SessionReplayEvent =
  | SessionReplayUserRecord
  | SessionStepRecord
  | SessionTurnEndRecord;
