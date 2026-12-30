/**
 * 纯文本文件编辑与读取窗口算法（不依赖 fs / vscode，供各宿主工具层复用）。
 *
 * 约定：
 * - read 侧统一以 LF 返回文本；edit 侧内部把文档与 oldText/newText 的换行都归一为 LF 匹配，
 *   再把替换文本还原为文件主导换行（CRLF/LF），并保留 BOM。
 * - 匹配只做 EOL 等价 + 严格精确匹配，不做缩进/相似度模糊落笔，避免把过期片段改到错误位置。
 */

export type TextLineEnding = "lf" | "crlf";

export interface LineWindowOptions {
  startLine?: number;
  endLine?: number;
  maxLines: number;
}

export interface LineWindow {
  /** 实际返回起始行（1-based） */
  start: number;
  /** 实际返回结束行（1-based，包含）；空区间时小于 start */
  end: number;
  /** 调用方期望读到的结束行（已按 totalLines 夹紧） */
  requestedEnd: number;
  /** 请求范围是否因单次行数上限未读全 */
  truncated: boolean;
  /** 该段之后是否还有未读行 */
  hasMore: boolean;
  nextStartLine?: number;
}

export interface TextLinesSlice {
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  hasMore: boolean;
  nextStartLine?: number;
  lineEnding: TextLineEnding;
}

/** 计算行窗口：省略 endLine 时从 startLine 起最多读 maxLines 行，保持 1-based 闭区间语义 */
export function computeLineWindow(
  totalLines: number,
  options: LineWindowOptions,
): LineWindow {
  const maxLines = Math.max(1, Math.floor(options.maxLines));
  const rawStart = Number.isFinite(options.startLine)
    ? Math.floor(options.startLine!)
    : 1;
  const start = Math.max(1, rawStart);

  if (totalLines <= 0 || start > totalLines) {
    return {
      start,
      end: Math.max(0, start - 1),
      requestedEnd: Math.max(0, start - 1),
      truncated: false,
      hasMore: false,
    };
  }

  const requestedEnd =
    options.endLine !== undefined && Number.isFinite(options.endLine)
      ? Math.min(totalLines, Math.max(1, Math.floor(options.endLine)))
      : totalLines;
  const end = Math.max(start - 1, Math.min(requestedEnd, start + maxLines - 1));
  const truncated = end < requestedEnd;
  const hasMore = end < totalLines;
  return {
    start,
    end,
    requestedEnd,
    truncated,
    hasMore,
    ...(hasMore ? { nextStartLine: end + 1 } : {}),
  };
}

interface NormalizedDocument {
  /** 去掉 BOM 后的文本 */
  body: string;
  bom: string;
  /** 换行统一为 LF 的文本 */
  normalized: string;
  /** 由 CRLF 压缩而来的 LF 在 normalized 中的下标（升序） */
  crlfNewlines: number[];
  lineEnding: TextLineEnding;
  eol: "\r\n" | "\n";
}

function normalizeDocument(raw: string): NormalizedDocument {
  const hasBom = raw.startsWith("\uFEFF");
  const body = hasBom ? raw.slice(1) : raw;
  const parts: string[] = [];
  const crlfNewlines: number[] = [];
  let normLength = 0;
  let crlfCount = 0;
  let lfCount = 0;
  let pos = 0;

  while (pos < body.length) {
    const crIndex = body.indexOf("\r", pos);
    if (crIndex === -1) {
      const rest = body.slice(pos);
      lfCount += countNewlines(rest);
      parts.push(rest);
      break;
    }
    const segment = body.slice(pos, crIndex);
    lfCount += countNewlines(segment);
    parts.push(segment);
    normLength += segment.length;
    parts.push("\n");
    if (body[crIndex + 1] === "\n") {
      crlfCount += 1;
      crlfNewlines.push(normLength);
      pos = crIndex + 2;
    } else {
      // 孤立 CR 按换行处理，长度不变
      pos = crIndex + 1;
    }
    normLength += 1;
  }

  return {
    body,
    bom: hasBom ? "\uFEFF" : "",
    normalized: parts.join(""),
    crlfNewlines,
    lineEnding: crlfCount > lfCount ? "crlf" : "lf",
    eol: crlfCount > lfCount ? "\r\n" : "\n",
  };
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    count += 1;
  }
  return count;
}

/**
 * normalized 边界下标映射回原始字符串（含 BOM）的边界下标。
 * crlfNewlines 记录的是由 CRLF 压缩出的 \n 在 normalized 中的下标；
 * 被删掉的 \r 位于该下标的左侧，因此只有 normOffset 严格大于它时才被跨过。
 */
function toRawOffset(doc: NormalizedDocument, normOffset: number): number {
  let low = 0;
  let high = doc.crlfNewlines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (doc.crlfNewlines[mid]! < normOffset) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return doc.bom.length + normOffset + low;
}

/** 把文本切为逻辑行：以换行结尾的文件末尾不多出空行；空文件为 0 行 */
function toLogicalLines(normalized: string): string[] {
  if (normalized === "") {
    return [];
  }
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

/** 把行窗口结果整理为工具层返回结构 */
export function toLineWindowResult(
  lines: readonly string[],
  totalLines: number,
  window: LineWindow,
  lineEnding: TextLineEnding,
): TextLinesSlice {
  const isEmpty = window.end < window.start;
  return {
    content: lines.slice(window.start - 1, window.end).join("\n"),
    totalLines,
    startLine: isEmpty ? 0 : window.start,
    endLine: isEmpty ? 0 : window.end,
    truncated: window.truncated,
    hasMore: window.hasMore,
    lineEnding,
    ...(window.hasMore && window.nextStartLine !== undefined
      ? { nextStartLine: window.nextStartLine }
      : {}),
  };
}

/** 把文本按指定行窗口切片（内容统一 LF），返回行元数据 */
export function sliceTextLines(rawText: string, options: LineWindowOptions): TextLinesSlice {
  const doc = normalizeDocument(rawText);
  const lines = toLogicalLines(doc.normalized);
  const window = computeLineWindow(lines.length, options);
  return toLineWindowResult(lines, lines.length, window, doc.lineEnding);
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

export interface TextEditClosest extends LineRange {
  similarity: number;
  preview: string;
  differences: Array<{ line: number; expected: string; actual: string }>;
}

export type TextEditOutcome =
  | {
      ok: true;
      /** 原始文本中的替换起点（UTF-16 偏移，含 BOM） */
      start: number;
      /** 原始文本中的替换终点（UTF-16 偏移，含 BOM） */
      end: number;
      /** 已按文件 EOL 转换后的替换文本 */
      replacement: string;
      startLine: number;
      endLine: number;
      lineEnding: TextLineEnding;
      replaced: 1;
      /** 替换完成后附近带行号的预览（用于结果回执，不可直接复制回 oldText） */
      preview: string;
    }
  | {
      ok: false;
      code: "empty-old" | "no-change" | "not-found" | "ambiguous";
      message: string;
      totalMatches?: number;
      candidates?: LineRange[];
      closest?: TextEditClosest;
      lineEnding?: TextLineEnding;
    };

function lineRangeOfSpan(normalized: string, start: number, end: number): LineRange {
  const startLine = countNewlines(normalized.slice(0, start)) + 1;
  const innerEnd = Math.max(start, end - 1);
  const endLine = countNewlines(normalized.slice(0, innerEnd)) + 1;
  return { startLine, endLine };
}

function clipLine(line: string, maxChars = 200): string {
  return line.length > maxChars ? `${line.slice(0, maxChars)}…` : line;
}

function numberedLines(lines: readonly string[], firstLine: number): string {
  return lines.map((line, i) => `${firstLine + i}| ${clipLine(line)}`).join("\n");
}

function bigrams(text: string): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i + 1 < text.length; i += 1) {
    const key = text.slice(i, i + 2);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

function diceSimilarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) {
    return a === b ? 1 : 0;
  }
  const left = bigrams(a);
  const right = bigrams(b);
  let shared = 0;
  for (const [key, count] of left) {
    shared += Math.min(count, right.get(key) ?? 0);
  }
  return (2 * shared) / (a.length - 1 + b.length - 1);
}

/** 查找最相近的等高窗口（只看候选，绝不自动落笔） */
function findClosestRegion(normalized: string, oldNorm: string): TextEditClosest | undefined {
  const lines = toLogicalLines(normalized);
  const oldLines = oldNorm.endsWith("\n") ? oldNorm.slice(0, -1).split("\n") : oldNorm.split("\n");
  const count = oldLines.length;
  if (count === 0 || lines.length === 0 || count > lines.length) {
    return undefined;
  }
  const trimmedLines = lines.map((line) => line.trim());
  const wanted = oldLines.map((line) => line.trim());
  const contentFlags = wanted.map((line) => line.length > 0);
  if (!contentFlags.some(Boolean)) {
    return undefined;
  }

  const scored: Array<[number, number]> = [];
  for (let i = 0; i + count <= lines.length; i += 1) {
    let equal = 0;
    for (let j = 0; j < count; j += 1) {
      if (contentFlags[j] && trimmedLines[i + j] === wanted[j]) {
        equal += 1;
      }
    }
    if (equal > 0) {
      scored.push([equal, i]);
    }
  }
  if (scored.length === 0) {
    return undefined;
  }
  scored.sort((a, b) => b[0] - a[0]);
  const candidates = scored.slice(0, 25).map((entry) => entry[1]);

  const target = wanted.join("\n");
  let best: { start: number; similarity: number } | undefined;
  for (const start of candidates) {
    const similarity = diceSimilarity(trimmedLines.slice(start, start + count).join("\n"), target);
    if (!best || similarity > best.similarity) {
      best = { start, similarity };
    }
  }
  if (!best || best.similarity < 0.3) {
    return undefined;
  }

  const differences: Array<{ line: number; expected: string; actual: string }> = [];
  for (let j = 0; j < count && differences.length < 5; j += 1) {
    const actual = lines[best.start + j]!;
    if (actual !== oldLines[j]) {
      differences.push({ line: best.start + j + 1, expected: oldLines[j]!, actual });
    }
  }

  return {
    startLine: best.start + 1,
    endLine: best.start + count,
    similarity: Math.round(best.similarity * 1000) / 1000,
    preview: numberedLines(lines.slice(best.start, best.start + count), best.start + 1),
    differences,
  };
}

function findAlreadyAppliedLine(normalized: string, newNorm: string): number | undefined {
  if (!newNorm.trim()) {
    return undefined;
  }
  const index = normalized.indexOf(newNorm);
  if (index === -1) {
    return undefined;
  }
  return countNewlines(normalized.slice(0, index)) + 1;
}

function formatNotFoundMessage(
  fileLabel: string,
  doc: NormalizedDocument,
  normalizedOld: string,
  normalizedNew: string,
): { message: string; closest?: TextEditClosest } {
  const notes: string[] = [];
  const eolNote =
    doc.lineEnding === "crlf"
      ? "（文件使用 CRLF 换行，已按换行等价规则自动处理，请检查文本内容是否已变化）"
      : "";
  notes.push(`oldText 未在 ${fileLabel} 中找到，未做任何修改${eolNote}。`);

  const closest = findClosestRegion(doc.normalized, normalizedOld);
  if (closest) {
    notes.push(
      `最相近的位置在第 ${closest.startLine}-${closest.endLine} 行（相似度 ${closest.similarity}），当前原文为：\n${closest.preview}`,
    );
    if (closest.differences.length > 0) {
      const diffLines = closest.differences
        .map((d) => `第 ${d.line} 行：oldText 为 ${JSON.stringify(d.expected)}，文件中为 ${JSON.stringify(d.actual)}`)
        .join("\n");
      notes.push(`差异行：\n${diffLines}`);
    }
  }

  const appliedLine = findAlreadyAppliedLine(doc.normalized, normalizedNew);
  if (appliedLine !== undefined) {
    notes.push(`注意：newText 已出现在文件第 ${appliedLine} 行附近，该修改可能此前已经生效。`);
  }
  if (!closest && appliedLine === undefined) {
    notes.push("请先用 read_file 读取对应行范围确认当前内容后再重试。");
  }
  return { message: notes.join("\n"), ...(closest ? { closest } : {}) };
}

function buildEditPreview(
  nextText: string,
  replacementStart: number,
  replacementEnd: number,
): { startLine: number; endLine: number; preview: string } {
  const body = nextText.startsWith("\uFEFF") ? nextText.slice(1) : nextText;
  const preOffset = Math.max(0, replacementStart - (nextText.length - body.length));
  const startLine = countNewlines(body.slice(0, preOffset)) + 1;
  const inserted = replacementEnd - replacementStart;
  let endLine = startLine;
  if (inserted > 0) {
    const insertedText = body.slice(preOffset, preOffset + inserted).replace(/\r\n?/g, "\n");
    const newlines = countNewlines(insertedText);
    endLine = startLine + newlines - (insertedText.endsWith("\n") ? 1 : 0);
  }
  const normalizedBody = body.replace(/\r\n?/g, "\n");
  const lines = normalizedBody.split("\n");
  const fromLine = Math.max(1, startLine - 1);
  const toLine = Math.min(lines.length, Math.max(startLine, endLine) + 1);
  const preview = numberedLines(lines.slice(fromLine - 1, toLine), fromLine);
  return { startLine, endLine: Math.max(startLine, endLine), preview };
}

/**
 * 对文本执行单次严格精确替换（CRLF/LF 等价，保留 BOM 与主导 EOL）。
 * 成功返回原始字符串区间与替换文本，供宿主用编辑器编辑接口应用。
 */
export function applyTextEdit(
  content: string,
  oldText: string,
  newText: string,
  fileLabel = "文件",
): TextEditOutcome {
  if (oldText.length === 0) {
    return { ok: false, code: "empty-old", message: "oldText 不能为空" };
  }
  if (oldText === newText) {
    return { ok: false, code: "no-change", message: "oldText 与 newText 完全相同，无需修改" };
  }

  const doc = normalizeDocument(content);
  const normalizedOld = oldText.replace(/\r\n?/g, "\n");
  const normalizedNew = newText.replace(/\r\n?/g, "\n");

  const spans: Array<{ start: number; end: number }> = [];
  let totalMatches = 0;
  let from = 0;
  while (totalMatches < 10_000) {
    const index = doc.normalized.indexOf(normalizedOld, from);
    if (index === -1) {
      break;
    }
    totalMatches += 1;
    if (spans.length < 10) {
      spans.push({ start: index, end: index + normalizedOld.length });
    }
    from = index + 1;
  }

  if (totalMatches === 0) {
    const { message, closest } = formatNotFoundMessage(fileLabel, doc, normalizedOld, normalizedNew);
    return {
      ok: false,
      code: "not-found",
      message,
      lineEnding: doc.lineEnding,
      ...(closest ? { closest } : {}),
    };
  }

  if (totalMatches > 1) {
    const candidates: LineRange[] = [];
    for (const span of spans) {
      candidates.push(lineRangeOfSpan(doc.normalized, span.start, span.end));
    }
    const shown = candidates.map((c) => `第 ${c.startLine}-${c.endLine} 行`).join("、");
    return {
      ok: false,
      code: "ambiguous",
      totalMatches,
      candidates,
      lineEnding: doc.lineEnding,
      message:
        `oldText 在 ${fileLabel} 中匹配到 ${totalMatches} 处（出现在 ${shown}${totalMatches > candidates.length ? " 等" : ""}），` +
        "未做任何修改。请补充前后上下文使其唯一匹配后再重试。",
    };
  }

  const span = spans[0]!;
  const start = toRawOffset(doc, span.start);
  const end = toRawOffset(doc, span.end);
  const replacement =
    doc.eol === "\n" ? normalizedNew : normalizedNew.replace(/\n/g, doc.eol);
  const nextText = content.slice(0, start) + replacement + content.slice(end);
  const pos = buildEditPreview(nextText, start, start + replacement.length);

  return {
    ok: true,
    start,
    end,
    replacement,
    startLine: pos.startLine,
    endLine: pos.endLine,
    lineEnding: doc.lineEnding,
    replaced: 1,
    preview: pos.preview,
  };
}
