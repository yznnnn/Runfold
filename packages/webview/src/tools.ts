import type { UiToolCall } from "./state/types.ts";

const MAX_COMMAND_VALUE_CHARS = 80;

/** 结果预览的行数上限，超出部分通过「查看全部」弹层展示 */
export const TOOL_RESULT_PREVIEW_LINES = 20;
/** 结果预览的字符数上限 */
export const TOOL_RESULT_PREVIEW_CHARS = 4000;

export type ToolCommandTokenKind = "flag" | "value" | "short";

export interface ToolCommandToken {
  kind: ToolCommandTokenKind;
  text: string;
}

export interface ToolCommand {
  tokens: ToolCommandToken[];
  /** 是否存在被降级为占位符的参数值（多行文本、超长文本或复杂结构） */
  shortened: boolean;
}

export interface ToolResultPreview {
  lines: string[];
  truncated: boolean;
  hiddenLineCount: number;
  hiddenCharCount: number;
}

export const TOOL_STATUS_TEXT: Record<UiToolCall["status"], string> = {
  running: "执行中...",
  done: "完成",
  error: "失败",
};

export function toolDurationMs(tool: UiToolCall): number | undefined {
  if (tool.startedAt === undefined || tool.endedAt === undefined) {
    return undefined;
  }
  return Math.max(0, tool.endedAt - tool.startedAt);
}

export function toolErrorSummary(tool: UiToolCall): string | undefined {
  if (tool.status !== "error" || !tool.result) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(tool.result) as Record<string, unknown>;
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim().split(/\r?\n/)[0]!.slice(0, 80);
    }
    if (typeof parsed.exitCode === "number") {
      const stderr = typeof parsed.stderr === "string" ? parsed.stderr.trim() : "";
      const firstLine = stderr ? stderr.split(/\r?\n/)[0]!.slice(0, 60) : "";
      return firstLine ? `exit ${parsed.exitCode} · ${firstLine}` : `exit ${parsed.exitCode}`;
    }
  } catch {
    // 非 JSON 结果按纯文本处理
  }
  return tool.result.trim().split(/\r?\n/)[0]?.slice(0, 80);
}

function formatCommandValue(value: unknown): { text: string; shortened: boolean } {
  if (typeof value === "string") {
    if (value.includes("\n") || value.includes("\r")) {
      return { text: `<${value.split(/\r?\n/).length} 行>`, shortened: true };
    }
    if (value.length > MAX_COMMAND_VALUE_CHARS) {
      return { text: `<${value.length} 字符>`, shortened: true };
    }
    if (!value || !/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
      return { text: JSON.stringify(value), shortened: false };
    }
    return { text: value, shortened: false };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { text: String(value), shortened: false };
  }
  if (value === null) {
    return { text: "null", shortened: false };
  }
  if (typeof value === "object") {
    const compact = JSON.stringify(value) ?? "";
    if (compact.length <= MAX_COMMAND_VALUE_CHARS) {
      return { text: compact, shortened: false };
    }
    return {
      text: Array.isArray(value) ? `<${value.length} 项>` : "<对象>",
      shortened: true,
    };
  }
  return { text: String(value), shortened: false };
}

/** 将参数序列化为 `--key value` 形式的终端指令分段 */
export function buildToolCommand(argsText: string): ToolCommand {
  const tokens: ToolCommandToken[] = [];
  let shortened = false;
  const pushValue = (value: unknown): void => {
    const formatted = formatCommandValue(value);
    tokens.push({ kind: formatted.shortened ? "short" : "value", text: formatted.text });
    shortened ||= formatted.shortened;
  };
  const raw = argsText.trim();
  if (!raw) {
    return { tokens, shortened };
  }
  let parsed: unknown;
  let valid = true;
  try {
    parsed = JSON.parse(raw);
  } catch {
    valid = false;
  }
  if (!valid) {
    // 流式输出期间参数可能尚未闭合，按原始文本降级展示
    const singleLine = raw.replace(/\s+/g, " ");
    tokens.push({ kind: "flag", text: "--args" });
    if (singleLine.length > MAX_COMMAND_VALUE_CHARS) {
      tokens.push({ kind: "short", text: `<${singleLine.length} 字符>` });
      shortened = true;
    } else {
      tokens.push({ kind: "value", text: singleLine });
    }
    return { tokens, shortened };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === undefined) {
        continue;
      }
      tokens.push({ kind: "flag", text: `--${key}` });
      pushValue(value);
    }
  } else {
    tokens.push({ kind: "flag", text: "--args" });
    pushValue(parsed);
  }
  return { tokens, shortened };
}

/** 格式化详情弹层中的原始参数 JSON，非 JSON 文本原样返回 */
export function formatToolArgsDetail(argsText: string): string {
  const raw = argsText.trim();
  if (!raw) {
    return "（无参数）";
  }
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** 截断结果预览，并记录被隐藏的行数或字符数 */
export function previewToolResult(result: string): ToolResultPreview {
  const lines = result.split(/\r?\n/);
  if (lines.length <= TOOL_RESULT_PREVIEW_LINES && result.length <= TOOL_RESULT_PREVIEW_CHARS) {
    return { lines, truncated: false, hiddenLineCount: 0, hiddenCharCount: 0 };
  }
  const hiddenLineCount = Math.max(0, lines.length - TOOL_RESULT_PREVIEW_LINES);
  let previewText = lines.slice(0, TOOL_RESULT_PREVIEW_LINES).join("\n");
  if (previewText.length > TOOL_RESULT_PREVIEW_CHARS) {
    previewText = previewText.slice(0, TOOL_RESULT_PREVIEW_CHARS);
  }
  return {
    lines: previewText.split("\n"),
    truncated: true,
    hiddenLineCount,
    hiddenCharCount: Math.max(0, result.length - previewText.length),
  };
}

const ERROR_LINE_PATTERN = /\b(error|exception|failed|failure|fatal|assertionerror|traceback)\b/i;

/** 失败状态下需要标红的输出行：匹配错误关键字的行，否则取首个非空行 */
export function toolErrorLineIndexes(lines: string[]): number[] {
  const matched: number[] = [];
  lines.forEach((line, index) => {
    if (ERROR_LINE_PATTERN.test(line)) {
      matched.push(index);
    }
  });
  if (matched.length > 0) {
    return matched;
  }
  const firstLine = lines.findIndex((line) => line.trim().length > 0);
  return firstLine >= 0 ? [firstLine] : [];
}

export function extractSources(tool: UiToolCall): Array<{ title: string; url: string }> {
  if (tool.name !== "web_search" || tool.status !== "done" || !tool.result) {
    return [];
  }
  try {
    const parsed = JSON.parse(tool.result) as { results?: unknown };
    if (!Array.isArray(parsed.results)) {
      return [];
    }
    return parsed.results.flatMap((item) => {
      const record = item as { title?: unknown; url?: unknown };
      if (typeof record.url !== "string" || !/^https?:\/\//i.test(record.url)) {
        return [];
      }
      const title =
        typeof record.title === "string" && record.title ? record.title : record.url;
      return [{ title, url: record.url }];
    });
  } catch {
    return [];
  }
}
