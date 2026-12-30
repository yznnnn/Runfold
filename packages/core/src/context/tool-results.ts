import type { ChatMessage } from "../shared/messages.ts";
import { charTokenWeight, estimateTextTokens } from "./tokens.ts";

const OMITTED_TOOL_RESULT_PREFIX = "[较早的工具输出已省略";
const TRUNCATED_MARKER_TAG = "工具输出过长已截断";
/** 被省略工具结果保留的开头预览长度，帮助模型判断是否需要重新调用工具 */
const PREVIEW_CHARS = 120;
/** 截断后保留的头部比例，尾部保留剩余部分（命令错误、文件末尾常在尾部） */
const HEAD_RATIO = 0.65;

/** 判断工具结果是否已被替换为省略占位 */
export function isOmittedToolResult(message: ChatMessage): boolean {
  return message.role === "tool" && message.content.startsWith(OMITTED_TOOL_RESULT_PREFIX);
}

function sliceHeadByTokens(chars: readonly string[], budget: number): string {
  let used = 0;
  let end = 0;
  while (end < chars.length) {
    const weight = charTokenWeight(chars[end]!);
    if (used + weight > budget) {
      break;
    }
    used += weight;
    end += 1;
  }
  return chars.slice(0, end).join("");
}

function sliceTailByTokens(chars: readonly string[], budget: number): string {
  let used = 0;
  let start = chars.length;
  while (start > 0) {
    const weight = charTokenWeight(chars[start - 1]!);
    if (used + weight > budget) {
      break;
    }
    used += weight;
    start -= 1;
  }
  return chars.slice(start).join("");
}

function buildTruncatedMarker(
  omittedChars: number,
  omittedTokens: number,
  originalTokens: number,
  totalChars: number,
): string {
  return `\n…[${TRUNCATED_MARKER_TAG}：已省略中间 ${omittedChars}/${totalChars} 字符（约 ${omittedTokens} tokens），原始约 ${originalTokens} tokens；如需完整内容请重新调用工具并缩小读取范围]…\n`;
}

export interface ToolContentTruncateResult {
  content: string;
  truncated: boolean;
}

/**
 * 将超长工具结果在保留开头与结尾的前提下中间截断到 token 预算内，
 * 并插入省略说明。截断基于与预算相同的估算器，保证结果不超过预算。
 */
export function truncateToolContent(content: string, maxTokens: number): ToolContentTruncateResult {
  const originalTokens = estimateTextTokens(content);
  if (originalTokens <= maxTokens) {
    return { content, truncated: false };
  }
  if (maxTokens <= 0) {
    return { content: "", truncated: true };
  }
  const chars = Array.from(content);
  const markerReserve = estimateTextTokens(
    buildTruncatedMarker(
      chars.length,
      Math.ceil(originalTokens),
      Math.ceil(originalTokens),
      chars.length,
    ),
  );
  const available = maxTokens - markerReserve;
  if (available < 2) {
    return {
      content: `[${TRUNCATED_MARKER_TAG}：原始约 ${Math.ceil(originalTokens)} tokens，已全部省略；如需内容请重新调用工具]`,
      truncated: true,
    };
  }
  const headBudget = available * HEAD_RATIO;
  const tailBudget = available - headBudget;
  const head = sliceHeadByTokens(chars, headBudget);
  const tail = sliceTailByTokens(chars, tailBudget);
  const headTokens = estimateTextTokens(head);
  const tailTokens = estimateTextTokens(tail);
  const omittedChars = Math.max(0, chars.length - head.length - tail.length);
  const omittedTokens = Math.max(0, originalTokens - headTokens - tailTokens);
  const marker = buildTruncatedMarker(
    omittedChars,
    Math.ceil(omittedTokens),
    Math.ceil(originalTokens),
    chars.length,
  );
  return { content: `${head}${marker}${tail}`, truncated: true };
}

export interface ToolResultTruncateResult {
  message: ChatMessage;
  changed: boolean;
}

/** 对单条工具消息做超长截断，不修改原消息对象 */
export function truncateToolResult(
  message: ChatMessage,
  maxTokens: number,
): ToolResultTruncateResult {
  if (message.role !== "tool") {
    return { message, changed: false };
  }
  const result = truncateToolContent(message.content, maxTokens);
  if (!result.truncated) {
    return { message, changed: false };
  }
  return { message: { ...message, content: result.content }, changed: true };
}

/** 把较早的工具结果替换为省略占位，保留 toolCallId / toolName 以维持协议配对 */
export function omitToolResultContent(message: ChatMessage): ChatMessage {
  if (message.role !== "tool") {
    return message;
  }
  const tokens = Math.ceil(estimateTextTokens(message.content));
  const preview = message.content.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
  const name = message.toolName || message.toolCallId || "工具";
  const previewNote = preview
    ? `；开头预览：${preview}${message.content.length > PREVIEW_CHARS ? "…" : ""}`
    : "";
  return {
    ...message,
    content:
      `${OMITTED_TOOL_RESULT_PREFIX}：${name}，原始约 ${tokens} tokens / ${message.content.length} 字符` +
      `${previewNote}。如仍需该信息，请重新调用工具或读取文件。]`,
  };
}
