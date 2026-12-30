import type { ChatMessage } from "../shared/messages.ts";
import type { ImageAttachment } from "../shared/model.ts";

export interface FileContextItem {
  kind: "file";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
}

export interface SelectionContextItem {
  kind: "selection";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 选区起始行（从 1 开始，包含） */
  startLine: number;
  /** 选区结束行（从 1 开始，包含） */
  endLine: number;
}

/** XLSX 表格选区上下文（工作表 + A1 区域） */
export interface XlsxRangeContextItem {
  kind: "xlsx-range";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 工作表名称 */
  sheet: string;
  /** A1 区域，如 E8:G10 或单格 B2 */
  range: string;
  /** 可选的内容预览 */
  preview?: string;
}

/** DOCX 文档选区上下文（段落锚点 + 选中文本摘录） */
export interface DocxSelectionContextItem {
  kind: "docx-selection";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 段落稳定 ID（引擎 paraId） */
  paraId: string;
  /** 段落所属 story（body / 表格单元格等，可选） */
  story?: string;
  /** 跨段选区的结束段落 ID（与 paraId 相同时可省略） */
  endParaId?: string;
  /** 段落序号（从 1 开始，可选） */
  paragraph?: number;
  /** 选区结束段落序号（从 1 开始，跨段选区时提供） */
  paragraphEnd?: number;
  /** 选区起始字符偏移（0 开始，含；位于 paraId 段落内） */
  charStart?: number;
  /** 选区结束字符偏移（0 开始，不含；跨段选区时位于 endParaId 段落内） */
  charEnd?: number;
  /** 选中的文本摘录 */
  quote?: string;
}

/** PPTX 幻灯片选区上下文（页码 + 选中元素） */
export interface PptxSelectionContextItem {
  kind: "pptx-selection";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 幻灯片页码（从 1 开始） */
  slide: number;
  /** 选中的元素类型 */
  target?: "slide" | "shape" | "text";
  /** 幻灯片会话内 ID（用于定位回跳） */
  slideId?: string;
  /** 形状 ID（可选） */
  shapeId?: string;
  /** 文本 story ID（可选） */
  storyId?: string;
  /** 文本选区偏移（UTF-16，可选） */
  anchor?: number;
  focus?: number;
  /** 形状名称（引擎 snapshot 中的可读名称，可选） */
  shapeName?: string;
  /** 选中的文本摘录 */
  quote?: string;
}

export type OfficeContextItem =
  | XlsxRangeContextItem
  | DocxSelectionContextItem
  | PptxSelectionContextItem;

export type ChatContextItem =
  | FileContextItem
  | SelectionContextItem
  | OfficeContextItem;

/**
 * 一次用户提交：进入模型上下文的正文与图片附件。
 * 附加上下文（文件 / 选区 / Office 引用）已在运行层拼进正文，这里不再区分来源。
 */
export class UserInput {
  readonly content: string;
  readonly images: readonly ImageAttachment[];

  constructor(content: string, images: readonly ImageAttachment[] = []) {
    this.content = content;
    this.images = images;
  }

  /** 写入会话历史的 user 消息 */
  toMessage(): ChatMessage {
    return {
      role: "user",
      content: this.content,
      ...(this.images.length > 0 ? { images: [...this.images] } : {}),
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function toNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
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

/** 可选文本字段：去首尾空白，超长截断；空串视为未提供 */
function optionalText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const text = raw.trim();
  if (!text) {
    return undefined;
  }
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** 规范化 XLSX 区域地址（大写、去空白；单格省略冒号） */
function normalizeXlsxRange(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const text = raw.trim().toUpperCase().replace(/\s+/g, "");
  const match = /^([A-Z]{1,3}[1-9]\d*)(?::([A-Z]{1,3}[1-9]\d*))?$/.exec(text);
  if (!match) {
    return null;
  }
  const start = match[1]!;
  const end = match[2];
  return !end || end === start ? start : `${start}:${end}`;
}

function isOfficeContextItem(item: ChatContextItem): item is OfficeContextItem {
  return (
    item.kind === "xlsx-range" || item.kind === "docx-selection" || item.kind === "pptx-selection"
  );
}

/** DOCX 选区段落标签（支持跨段范围） */
function docxParagraphLabel(item: Extract<OfficeContextItem, { kind: "docx-selection" }>): string {
  if (!item.paragraph) {
    return "";
  }
  return item.paragraphEnd ? `第${item.paragraph}-${item.paragraphEnd}段` : `第${item.paragraph}段`;
}

function pptxTargetLabel(item: Extract<OfficeContextItem, { kind: "pptx-selection" }>): string {
  return item.target === "text" ? "文本" : item.target === "shape" ? "形状" : item.target === "slide" ? "整页" : "";
}

/** Office 选区在 chip 与提示词中的短定位标签 */
function officeAnchorLabel(item: OfficeContextItem): string {
  if (item.kind === "xlsx-range") {
    return `${item.sheet}!${item.range}`;
  }
  if (item.kind === "docx-selection") {
    return docxParagraphLabel(item) || "文档选区";
  }
  return `第${item.slide}页`;
}

function quoteSuffix(quote: string | undefined, maxLength = 60): string {
  const text = quote?.replace(/\s+/g, " ").trim();
  if (!text) {
    return "";
  }
  return `「${text.length > maxLength ? `${text.slice(0, maxLength)}…` : text}」`;
}

/** chip 上展示的 Office 选区细粒度标签，与选区粒度对应 */
function officeChipLabel(item: Extract<OfficeContextItem, { kind: "xlsx-range" | "docx-selection" | "pptx-selection" }>): string {
  if (item.kind === "xlsx-range") {
    return `${item.sheet}!${item.range}`;
  }
  if (item.kind === "docx-selection") {
    const base = docxParagraphLabel(item) || "文档选区";
    return `${base}${quoteSuffix(item.quote, 12)}`;
  }
  const base = `第${item.slide}页`;
  if (item.quote) {
    return `${base} · ${quoteSuffix(item.quote, 12)}`;
  }
  if (item.shapeName) {
    return `${base} · ${item.shapeName.length > 14 ? `${item.shapeName.slice(0, 14)}…` : item.shapeName}`;
  }
  const target = item.target === "text" ? "文本" : item.target === "shape" ? "形状" : "";
  return target ? `${base} · ${target}` : base;
}

function docxPromptDetail(item: Extract<OfficeContextItem, { kind: "docx-selection" }>): string {
  const range = item.paragraph
    ? item.paragraphEnd
      ? `${item.paragraph}-${item.paragraphEnd}`
      : `${item.paragraph}`
    : "";
  const base = range ? ` 第 ${range} 段` : "";
  const chars =
    !item.paragraphEnd && item.charStart !== undefined && item.charEnd !== undefined
      ? `（段内字符 ${item.charStart}-${item.charEnd}）`
      : "";
  return `${base}${chars}${quoteSuffix(item.quote)}`;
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
  if (raw.kind === "xlsx-range") {
    const sheet = optionalText(raw.sheet, 255);
    const range = normalizeXlsxRange(raw.range);
    if (!sheet || !range) {
      return null;
    }
    const preview = optionalText(raw.preview, 500);
    return { kind: "xlsx-range", path, sheet, range, ...(preview ? { preview } : {}) };
  }
  if (raw.kind === "docx-selection") {
    const paraId = optionalText(raw.paraId, 200);
    if (!paraId) {
      return null;
    }
    const story = optionalText(raw.story, 100);
    const endParaId = optionalText(raw.endParaId, 200);
    const paragraph = toPositiveInt(raw.paragraph);
    const paragraphEndRaw = toPositiveInt(raw.paragraphEnd);
    const paragraphEnd =
      paragraphEndRaw !== undefined && paragraph !== undefined && paragraphEndRaw > paragraph
        ? paragraphEndRaw
        : undefined;
    const charStartRaw = toNonNegativeInt(raw.charStart);
    const charEndRaw = toNonNegativeInt(raw.charEnd);
    const charStart =
      charStartRaw !== undefined && charEndRaw !== undefined
        ? Math.min(charStartRaw, charEndRaw)
        : charStartRaw;
    const charEnd =
      charStartRaw !== undefined && charEndRaw !== undefined
        ? Math.max(charStartRaw, charEndRaw)
        : charEndRaw;
    const quote = optionalText(raw.quote, 500);
    return {
      kind: "docx-selection",
      path,
      paraId,
      ...(story ? { story } : {}),
      ...(endParaId ? { endParaId } : {}),
      ...(paragraph ? { paragraph } : {}),
      ...(paragraphEnd ? { paragraphEnd } : {}),
      ...(charStart !== undefined ? { charStart } : {}),
      ...(charEnd !== undefined ? { charEnd } : {}),
      ...(quote ? { quote } : {}),
    };
  }
  if (raw.kind === "pptx-selection") {
    const slide = toPositiveInt(raw.slide);
    if (slide === undefined) {
      return null;
    }
    const target =
      raw.target === "slide" || raw.target === "shape" || raw.target === "text"
        ? raw.target
        : undefined;
    const slideId = optionalText(raw.slideId, 200);
    const shapeId = optionalText(raw.shapeId, 200);
    const storyId = optionalText(raw.storyId, 200);
    const anchor = toNonNegativeInt(raw.anchor);
    const focus = toNonNegativeInt(raw.focus);
    const shapeName = optionalText(raw.shapeName, 120);
    const quote = optionalText(raw.quote, 500);
    return {
      kind: "pptx-selection",
      path,
      slide,
      ...(target ? { target } : {}),
      ...(slideId ? { slideId } : {}),
      ...(shapeId ? { shapeId } : {}),
      ...(storyId ? { storyId } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      ...(focus !== undefined ? { focus } : {}),
      ...(shapeName ? { shapeName } : {}),
      ...(quote ? { quote } : {}),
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
  if (item.kind === "file") {
    return `file:${item.path}`;
  }
  if (item.kind === "selection") {
    return `selection:${item.path}:${item.startLine}:${item.endLine}`;
  }
  if (item.kind === "xlsx-range") {
    return `xlsx-range:${item.path}:${item.sheet}!${item.range}`;
  }
  if (item.kind === "docx-selection") {
    return `docx-selection:${item.path}:${item.story ?? ""}:${item.paraId}:${item.endParaId ?? ""}:${item.paragraphEnd ?? ""}:${item.charStart ?? ""}:${item.charEnd ?? ""}:${item.quote ?? ""}`;
  }
  return `pptx-selection:${item.path}:${item.slide}:${item.target ?? ""}:${item.slideId ?? ""}:${item.shapeId ?? ""}:${item.storyId ?? ""}:${item.anchor ?? ""}:${item.focus ?? ""}:${item.quote ?? ""}`;
}

export function formatContextLabel(item: ChatContextItem): string {
  if (item.kind === "file") {
    return item.path;
  }
  if (item.kind === "selection") {
    return item.startLine === item.endLine
      ? `${item.path}:${item.startLine}`
      : `${item.path}:${item.startLine}-${item.endLine}`;
  }
  return `${item.path}:${officeAnchorLabel(item)}`;
}

export function formatContextDescription(item: ChatContextItem): string {
  if (item.kind === "file") {
    return `文件：${item.path}`;
  }
  if (item.kind === "selection") {
    return item.startLine === item.endLine
      ? `选区：${item.path} 第 ${item.startLine} 行`
      : `选区：${item.path} 第 ${item.startLine}-${item.endLine} 行`;
  }
  if (item.kind === "xlsx-range") {
    return `表格选区：${item.path} 工作表「${item.sheet}」区域 ${item.range}`;
  }
  if (item.kind === "docx-selection") {
    const paragraph = item.paragraph ? ` 第 ${item.paragraph}${item.paragraphEnd ? `-${item.paragraphEnd}` : ""} 段` : "";
    const chars =
      !item.paragraphEnd && item.charStart !== undefined && item.charEnd !== undefined
        ? ` 字符 ${item.charStart}-${item.charEnd}`
        : "";
    return `文档选区：${item.path}${paragraph}${chars}${quoteSuffix(item.quote, 40)}`;
  }
  const details: string[] = [];
  const target = pptxTargetLabel(item);
  if (target) {
    details.push(item.shapeName && item.target !== "slide" ? `${target}「${item.shapeName}」` : target);
  }
  if (
    item.target === "text" &&
    item.anchor !== undefined &&
    item.focus !== undefined &&
    item.anchor !== item.focus
  ) {
    details.push(`字符 ${Math.min(item.anchor, item.focus)}-${Math.max(item.anchor, item.focus)}`);
  }
  const detailText = details.length > 0 ? `（${details.join("，")}）` : "";
  return `幻灯片选区：${item.path} 第 ${item.slide} 页${detailText}${quoteSuffix(item.quote, 40)}`;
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
  if (item.kind === "selection") {
    return item.startLine === item.endLine
      ? String(item.startLine)
      : `${item.startLine}-${item.endLine}`;
  }
  if (isOfficeContextItem(item)) {
    return officeChipLabel(item);
  }
  return "";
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
    let target: string;
    if (item.kind === "file") {
      target = `文件 \`${item.path}\``;
    } else if (item.kind === "selection") {
      target = `选区 \`${item.path}\` 第 ${item.startLine}-${item.endLine} 行`;
    } else if (item.kind === "xlsx-range") {
      const preview = item.preview ? `；内容预览：${item.preview}` : "";
      target = `表格选区 \`${item.path}\` 工作表「${item.sheet}」区域 ${item.range}${preview}`;
    } else if (item.kind === "docx-selection") {
      target = `文档选区 \`${item.path}\`${docxPromptDetail(item)}`;
    } else {
      const targetKind = pptxTargetLabel(item) || "选中元素";
      const kind =
        item.target === "shape" && item.shapeName
          ? `形状「${item.shapeName}」`
          : item.target === "shape" && item.shapeId
            ? `形状 ${item.shapeId}`
            : item.target === "text" && item.shapeName
              ? `文本「${item.shapeName}」`
              : targetKind;
      const range =
        item.target === "text" &&
        item.anchor !== undefined &&
        item.focus !== undefined &&
        item.anchor !== item.focus
          ? `，字符 ${Math.min(item.anchor, item.focus)}-${Math.max(item.anchor, item.focus)}`
          : "";
      target = `幻灯片选区 \`${item.path}\` 第 ${item.slide} 页（${kind}${range}）${quoteSuffix(item.quote)}`;
    }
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
