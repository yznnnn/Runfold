import type { ChatContextItem } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function normalizeContextPath(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().replace(/\\/g, "/");
  if (!normalized || normalized.length > 1000) {
    return null;
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return null;
  }
  return normalized;
}

/** 校验并规范化来自 Webview 或会话日志的上下文引用；非法项会被丢弃 */
export function normalizeContextItem(raw: unknown): ChatContextItem | null {
  if (!isRecord(raw)) {
    return null;
  }
  const path = normalizeContextPath(raw.path);
  if (!path) {
    return null;
  }
  if (raw.kind === "file") {
    return { kind: "file", path };
  }
  if (raw.kind === "selection") {
    const startLine = toPositiveInt(raw.startLine);
    const endLine = toPositiveInt(raw.endLine);
    if (startLine === undefined || endLine === undefined) {
      return null;
    }
    return {
      kind: "selection",
      path,
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
    };
  }
  return null;
}

export function normalizeContexts(raw: unknown): ChatContextItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const contexts: ChatContextItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const context = normalizeContextItem(item);
    if (!context) {
      continue;
    }
    const key = contextKey(context);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    contexts.push(context);
  }
  return contexts;
}

export function contextKey(item: ChatContextItem): string {
  return item.kind === "file"
    ? `file:${item.path}`
    : `selection:${item.path}:${item.startLine}:${item.endLine}`;
}

export function formatContextLabel(item: ChatContextItem): string {
  if (item.kind === "file") {
    return item.path;
  }
  return item.startLine === item.endLine
    ? `${item.path}:${item.startLine}`
    : `${item.path}:${item.startLine}-${item.endLine}`;
}

export function formatContextDescription(item: ChatContextItem): string {
  if (item.kind === "file") {
    return `文件：${item.path}`;
  }
  return item.startLine === item.endLine
    ? `选区：${item.path} 第 ${item.startLine} 行`
    : `选区：${item.path} 第 ${item.startLine}-${item.endLine} 行`;
}

/** 内联上下文 chip 的文本标记，同时用于输入区与用户消息内容的序列化 */
export function contextMarker(item: ChatContextItem): string {
  return `@${formatContextLabel(item)}`;
}

export function contextFileName(item: ChatContextItem): string {
  const segments = item.path.split("/");
  return segments[segments.length - 1] || item.path;
}

export function contextRangeLabel(item: ChatContextItem): string {
  if (item.kind === "file") {
    return "";
  }
  return item.startLine === item.endLine
    ? String(item.startLine)
    : `${item.startLine}-${item.endLine}`;
}

export type ContextContentPart =
  | { type: "text"; text: string }
  | { type: "context"; item: ChatContextItem };

/**
 * 把用户消息内容按内联 `@路径` / `@路径:行范围` 标记拆成文本与上下文片段；
 * 旧数据或文本中找不到标记的上下文会被放在最前面，保证仍可见。
 */
export function splitContentWithContexts(
  content: string,
  contexts: ChatContextItem[] = [],
): ContextContentPart[] {
  const pending = [...contexts];
  const parts: ContextContentPart[] = [];
  let cursor = 0;
  while (pending.length > 0) {
    let bestIndex = -1;
    let bestPending = -1;
    let bestMarker = "";
    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i]!;
      const marker = contextMarker(item);
      const index = content.indexOf(marker, cursor);
      if (index < 0) {
        continue;
      }
      if (
        bestIndex < 0 ||
        index < bestIndex ||
        (index === bestIndex && marker.length > bestMarker.length)
      ) {
        bestIndex = index;
        bestPending = i;
        bestMarker = marker;
      }
    }
    if (bestIndex < 0) {
      break;
    }
    if (bestIndex > cursor) {
      parts.push({ type: "text", text: content.slice(cursor, bestIndex) });
    }
    const [item] = pending.splice(bestPending, 1);
    if (item) {
      parts.push({ type: "context", item });
    }
    cursor = bestIndex + bestMarker.length;
  }
  if (cursor < content.length) {
    parts.push({ type: "text", text: content.slice(cursor) });
  }
  if (pending.length > 0) {
    parts.unshift(
      ...pending.map((item): ContextContentPart => ({ type: "context", item })),
    );
  }
  return parts;
}

export interface ComposerSegment {
  type: "text";
  text: string;
}

export type ComposerContentSegment =
  | ComposerSegment
  | { type: "context"; item: ChatContextItem };

/** 将输入区分段序列化为用户消息正文（chip 转为内联标记）与上下文列表 */
export function buildContentFromSegments(segments: ComposerContentSegment[]): {
  content: string;
  contexts: ChatContextItem[];
} {
  let content = "";
  const contexts: ChatContextItem[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    if (segment.type === "text") {
      content += segment.text;
      continue;
    }
    content += contextMarker(segment.item);
    const key = contextKey(segment.item);
    if (!seen.has(key)) {
      seen.add(key);
      contexts.push(segment.item);
    }
  }
  return { content, contexts };
}

/** 将附加上下文格式化为注入用户消息开头的文本块 */
export function formatContextPrompt(contexts: ChatContextItem[]): string {
  if (contexts.length === 0) {
    return "";
  }
  const lines = contexts.map((item, index) => {
    const target =
      item.kind === "file"
        ? `文件 \`${item.path}\``
        : `选区 \`${item.path}\` 第 ${item.startLine}-${item.endLine} 行`;
    return `${index + 1}. ${target}`;
  });
  return `附加上下文（路径相对于工作区根目录）：\n${lines.join("\n")}`;
}

export function buildUserPromptWithContext(
  text: string,
  contexts: ChatContextItem[] = [],
): string {
  if (contexts.length === 0) {
    return text;
  }
  const block = formatContextPrompt(contexts);
  return text ? `${block}\n\n${text}` : block;
}
