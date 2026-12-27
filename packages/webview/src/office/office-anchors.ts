import type { OfficeFormat, OfficeSelectionAnchor } from "@runfold/protocol";
import type { ActiveOfficeSelection } from "./office-selection";

export interface PptxShapeNode {
  id?: string;
  name?: string;
  title?: string;
  children?: PptxShapeNode[];
}

export function findPptxShape(shapes: PptxShapeNode[], id: string): PptxShapeNode | undefined {
  for (const shape of shapes) {
    if (shape.id === id) {
      return shape;
    }
    if (Array.isArray(shape.children)) {
      const found = findPptxShape(shape.children, id);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

export function findPptxShapeByName(shapes: PptxShapeNode[], name: string): PptxShapeNode | undefined {
  for (const shape of shapes) {
    const label = [shape.name, shape.title]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .find(Boolean);
    if (label === name) {
      return shape;
    }
    if (Array.isArray(shape.children)) {
      const found = findPptxShapeByName(shape.children, name);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

export interface DocxSelectionSnapshot {
  hasSelection?: boolean;
  startParagraphIndex?: number;
  endParagraphIndex?: number;
}

export interface AnchorExtractionResult {
  anchor: OfficeSelectionAnchor | null;
  /** 无可用选区时给用户的状态提示 */
  emptyMessage?: string;
}

interface DocxParagraphLike {
  story?: string;
  paraId: string;
  text?: string;
}

/**
 * DOCX 选区 → 会话锚点。
 * 引擎 readSelectionInfo 只给出段内 before/selectedText/paragraphText，字符偏移优先使用
 * before 长度（段内唯一可信），缺失或与原文不一致时再退回文本匹配。
 */
export async function extractDocxAnchor(
  api: any,
  selectionState: DocxSelectionSnapshot | null,
): Promise<AnchorExtractionResult> {
  const info = await api?.readSelectionInfo?.();
  const rawSelected = typeof info?.selectedText === "string" ? info.selectedText : "";
  const selectedText = rawSelected.trim();
  if (!info?.paraId || !selectedText) {
    return { anchor: null, emptyMessage: "请先在文档中选中文本" };
  }
  let paragraph: number | undefined;
  let paragraphEnd: number | undefined;
  const startIndex =
    typeof selectionState?.startParagraphIndex === "number" && selectionState.startParagraphIndex >= 0
      ? selectionState.startParagraphIndex
      : undefined;
  const endIndex =
    typeof selectionState?.endParagraphIndex === "number" && selectionState.endParagraphIndex >= 0
      ? selectionState.endParagraphIndex
      : undefined;
  if (startIndex !== undefined) {
    paragraph = startIndex + 1;
  }
  if (startIndex !== undefined && endIndex !== undefined && endIndex > startIndex) {
    paragraphEnd = endIndex + 1;
  }
  let story: string | undefined;
  let endParaId: string | undefined;
  let paragraphsList: DocxParagraphLike[] = [];
  try {
    const read = await api.readParagraphs({ view: "accepted" });
    if (read?.ok) {
      paragraphsList = (read.paragraphs ?? []) as DocxParagraphLike[];
      const startIdx = paragraphsList.findIndex((item) => item.paraId === info.paraId);
      if (startIdx >= 0) {
        const startParagraph = paragraphsList[startIdx];
        if (typeof startParagraph?.story === "string" && startParagraph.story) {
          story = startParagraph.story;
        }
        if (paragraph === undefined) {
          paragraph = startIdx + 1;
        }
        // 跨段选区：按摘录末行定位结束段落，记录 endParaId 与结束偏移
        if (rawSelected.includes("\n")) {
          const lines = rawSelected.split(/\r?\n/);
          const lastLine = lines[lines.length - 1] ?? "";
          if (lastLine) {
            let endIdx = -1;
            if (endIndex !== undefined && endIndex > startIdx && endIndex < paragraphsList.length) {
              const candidate = paragraphsList[endIndex];
              const candidateText = typeof candidate?.text === "string" ? candidate.text : "";
              if (candidateText.includes(lastLine)) {
                endIdx = endIndex;
              }
            }
            if (endIdx < 0) {
              endIdx = paragraphsList.findIndex(
                (item, index) =>
                  index > startIdx &&
                  typeof item.text === "string" &&
                  item.text.includes(lastLine),
              );
            }
            if (endIdx >= 0) {
              endParaId = paragraphsList[endIdx]?.paraId;
              paragraphEnd = endIdx + 1;
            }
          }
        }
      }
    }
  } catch {
    // 段落序号与 story 仅用于定位，读取失败时退化为按 paraId 引用
  }
  const paragraphText = typeof info.paragraphText === "string" ? info.paragraphText : "";
  const before = typeof info.before === "string" ? info.before : "";
  let charStart: number | undefined;
  let charEnd: number | undefined;
  if (!paragraphEnd && paragraphText) {
    if (before && paragraphText.startsWith(before + rawSelected)) {
      charStart = before.length;
      charEnd = before.length + rawSelected.length;
    } else {
      const directIndex = paragraphText.indexOf(rawSelected);
      if (directIndex >= 0) {
        charStart = directIndex;
        charEnd = directIndex + rawSelected.length;
      }
    }
  } else if (paragraphEnd && paragraphText && rawSelected.includes("\n")) {
    const lines = rawSelected.split(/\r?\n/);
    const firstLine = lines[0] ?? "";
    const lastLine = lines[lines.length - 1] ?? "";
    if (firstLine) {
      if (before && paragraphText.startsWith(before + firstLine)) {
        charStart = before.length;
      } else {
        const firstIndex = paragraphText.indexOf(firstLine);
        if (firstIndex >= 0) {
          charStart = firstIndex;
        }
      }
    }
    if (lastLine) {
      const endParagraph = endParaId
        ? paragraphsList.find((item) => item.paraId === endParaId)
        : undefined;
      const endText = typeof endParagraph?.text === "string" ? endParagraph.text : "";
      if (endText) {
        const lastIndex = endText.indexOf(lastLine);
        if (lastIndex >= 0) {
          charEnd = lastIndex + lastLine.length;
        }
      } else {
        charEnd = lastLine.length;
      }
    }
  }
  return {
    anchor: {
      format: "docx",
      paraId: info.paraId,
      ...(story ? { story } : {}),
      ...(endParaId ? { endParaId } : {}),
      ...(paragraph ? { paragraph } : {}),
      ...(paragraphEnd ? { paragraphEnd } : {}),
      ...(charStart !== undefined ? { charStart } : {}),
      ...(charEnd !== undefined ? { charEnd } : {}),
      quote: selectedText.slice(0, 500),
    },
  };
}

export async function extractXlsxAnchor(
  api: any,
  selection: ActiveOfficeSelection | null,
): Promise<AnchorExtractionResult> {
  if (!selection || selection.format !== "xlsx") {
    return { anchor: null, emptyMessage: "请先选中单元格区域" };
  }
  let sheet = `Sheet${selection.sheetIndex + 1}`;
  try {
    const catalog = await api?.readCells?.({ ranges: [] });
    const sheets = (catalog?.sheets ?? []) as Array<{ sheetId?: string; name?: string }>;
    const found =
      sheets.find((item) => item.sheetId === selection.sheetId) ?? sheets[selection.sheetIndex];
    if (found?.name) {
      sheet = found.name;
    }
  } catch {
    // 读取工作表目录失败时使用回退名称
  }
  return { anchor: { format: "xlsx", sheet, range: selection.range } };
}

export async function extractPptxAnchor(
  api: any,
  selection: ActiveOfficeSelection | null,
): Promise<AnchorExtractionResult> {
  if (!selection || selection.format !== "pptx") {
    return { anchor: null, emptyMessage: "请先选中幻灯片元素" };
  }
  let quote: string | undefined;
  let shapeName: string | undefined;
  try {
    const access = await api.handleAsync();
    const read = await access.readContent(
      selection.slideId ? { slideIds: [selection.slideId] } : undefined,
    );
    if (read?.ok) {
      const slides = (read.slides ?? []) as Array<{
        id?: string;
        shapes?: PptxShapeNode[];
      }>;
      const slide =
        slides.find((item) => item.id === selection.slideId) ?? slides[selection.slide - 1];
      if (slide && selection.shapeId) {
        const shape = findPptxShape(slide.shapes ?? [], selection.shapeId);
        const label = [shape?.name, shape?.title]
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .find(Boolean);
        if (label) {
          shapeName = label.slice(0, 120);
        }
      }
      if (
        selection.target === "text" &&
        selection.storyId &&
        selection.anchor !== undefined &&
        selection.focus !== undefined
      ) {
        const stories = (read.stories ?? []) as Array<{
          slideId?: string;
          shapeId?: string;
          storyId?: string;
          text?: string;
        }>;
        const story =
          stories.find((item) => item.storyId === selection.storyId) ??
          stories.find(
            (item) =>
              item.shapeId === selection.shapeId &&
              (!item.slideId || !selection.slideId || item.slideId === selection.slideId),
          );
        if (typeof story?.text === "string") {
          const start = Math.min(selection.anchor, selection.focus);
          const end = Math.max(selection.anchor, selection.focus);
          const text = story.text.slice(start, end).trim();
          if (text) {
            quote = text.slice(0, 500);
          }
        }
      }
    }
  } catch {
    // 文本摘录与形状名称可选，读取失败时仅保留页码与形状锚点
  }
  return {
    anchor: {
      format: "pptx",
      slide: selection.slide,
      target: selection.target,
      ...(selection.slideId ? { slideId: selection.slideId } : {}),
      ...(selection.shapeId ? { shapeId: selection.shapeId } : {}),
      ...(selection.storyId ? { storyId: selection.storyId } : {}),
      ...(selection.anchor !== undefined ? { anchor: selection.anchor } : {}),
      ...(selection.focus !== undefined ? { focus: selection.focus } : {}),
      ...(shapeName ? { shapeName } : {}),
      ...(quote ? { quote } : {}),
    },
  };
}

export async function extractSelectionAnchor(params: {
  format: OfficeFormat;
  api: any;
  docxSelection: DocxSelectionSnapshot | null;
  activeSelection: ActiveOfficeSelection | null;
}): Promise<AnchorExtractionResult> {
  if (params.format === "docx") {
    return extractDocxAnchor(params.api, params.docxSelection);
  }
  if (params.format === "xlsx") {
    return extractXlsxAnchor(params.api, params.activeSelection);
  }
  return extractPptxAnchor(params.api, params.activeSelection);
}
