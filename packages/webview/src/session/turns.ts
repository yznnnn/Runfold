import { formatContextLabel, splitContentWithContexts } from "@runfold/agent-core";
import type { UiAssistantMessage, UiMessage, UiUserMessage } from "../state/types.ts";

export type SessionTurnStatus = "done" | "streaming" | "error";

export interface SessionTurn {
  /** 锚定到用户消息元素的 id，同时作为导航项的唯一标识 */
  id: string;
  prompt: string;
  timestamp?: number;
  status: SessionTurnStatus;
  stepCount: number;
  toolCallCount: number;
}

export interface DeriveTurnsOptions {
  busy?: boolean;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed.replace(/\s+/g, " ");
    }
  }
  return "";
}

/** 提取一轮的提问摘要：优先用户正文首行，其次上下文引用、原始内容或图片占位 */
export function summarizeTurnPrompt(message: UiUserMessage): string {
  const parts = splitContentWithContexts(message.content, message.contexts ?? []);
  const text = parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join(" ");
  const line = firstNonEmptyLine(text);
  if (line) {
    return line;
  }
  const firstContext = message.contexts?.[0];
  if (firstContext) {
    return formatContextLabel(firstContext);
  }
  const fallback = firstNonEmptyLine(message.content);
  if (fallback) {
    return fallback;
  }
  if (message.images && message.images.length > 0) {
    return "图片消息";
  }
  return "新一轮对话";
}

function applyAssistant(turn: SessionTurn, message: UiAssistantMessage): void {
  turn.stepCount += message.steps.length;
  turn.toolCallCount += message.steps.reduce(
    (total, step) => total + step.toolCalls.length,
    0,
  );
  if (message.error) {
    turn.status = "error";
  } else if (message.streaming && turn.status === "done") {
    turn.status = "streaming";
  }
}

/** 按用户消息切分会话轮次，并把后续助手消息的进度与状态归并到当前轮 */
export function deriveSessionTurns(
  messages: UiMessage[],
  options: DeriveTurnsOptions = {},
): SessionTurn[] {
  const turns: SessionTurn[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      turns.push({
        id: message.id,
        prompt: summarizeTurnPrompt(message),
        ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
        status: "done",
        stepCount: 0,
        toolCallCount: 0,
      });
      continue;
    }
    const current = turns[turns.length - 1];
    if (current) {
      applyAssistant(current, message);
    }
  }
  // 用户刚提交、助手消息尚未创建时也视为进行中
  const last = turns[turns.length - 1];
  if (options.busy && last && last.status === "done") {
    last.status = "streaming";
  }
  return turns;
}
