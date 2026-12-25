import { contextKey, type ComposerContentSegment } from "@native-agent/agent-core/chat-context";
import type { ChatContextItem } from "@native-agent/agent-core/types";

export interface ComposerUiState {
  empty: boolean;
  canSend: boolean;
  slashQuery: string | null;
}

/** 由输入区分段计算空态、可发送状态与技能斜杠命令查询 */
export function buildComposerUiState(segments: ComposerContentSegment[]): ComposerUiState {
  const empty = segments.every(
    (segment) => segment.type === "text" && segment.text.length === 0,
  );
  const canSend = segments.some(
    (segment) =>
      segment.type === "context" ||
      (segment.type === "text" && segment.text.trim().length > 0),
  );
  const rawText = segments
    .filter((segment): segment is { type: "text"; text: string } => segment.type === "text")
    .map((segment) => segment.text)
    .join("");
  const slash = /^\/([a-z0-9-]*)$/.exec(rawText);
  return { empty, canSend, slashQuery: slash ? slash[1]! : null };
}

/**
 * 在末尾追加上下文引用，返回新的分段列表。
 * 已存在相同引用时返回 null（去重）；追加前会去掉末尾残留空白，避免 chip 被推到下一行。
 */
export function appendContextSegments(
  current: ComposerContentSegment[],
  item: ChatContextItem,
): ComposerContentSegment[] | null {
  const key = contextKey(item);
  if (
    current.some((segment) => segment.type === "context" && contextKey(segment.item) === key)
  ) {
    return null;
  }
  const next = [...current];
  while (next.length > 0) {
    const last = next[next.length - 1]!;
    if (last.type !== "text") {
      break;
    }
    const trimmed = last.text.replace(/\s+$/, "");
    if (trimmed === last.text) {
      break;
    }
    if (trimmed) {
      next[next.length - 1] = { type: "text", text: trimmed };
      break;
    }
    next.pop();
  }
  const last = next[next.length - 1];
  if (last && last.type === "text" && last.text.length > 0 && !/\s$/.test(last.text)) {
    next.push({ type: "text", text: " " });
  }
  next.push({ type: "context", item });
  next.push({ type: "text", text: " " });
  return next;
}

/** 仅保留文本分段（用于切换会话时清空内联上下文 chip） */
export function textOnlySegments(
  segments: ComposerContentSegment[],
): Array<{ type: "text"; text: string }> {
  return segments.filter(
    (segment): segment is { type: "text"; text: string } => segment.type === "text",
  );
}
