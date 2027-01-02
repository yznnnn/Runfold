import type { OfficeFormat } from "@runfold/protocol";
import { commandErrorMessage } from "./commands";

export interface DocxCommentTarget {
  paraId: string;
  search?: string;
}

/**
 * 判断容器内鼠标右键目标是否由 Runfold 自绘菜单接管：
 * 排除输入框原生菜单、XLSX 非网格区与 PPTX 缩略图/备注侧栏（引擎内部选择器集中在此处维护）。
 */
export function shouldInterceptContextMenu(format: OfficeFormat, target: Element | null): boolean {
  if (!target) {
    return false;
  }
  if (target.closest("input, textarea, [contenteditable='true']")) {
    return false;
  }
  if (format === "xlsx" && !target.closest('[data-testid="xlsx-scroll"]')) {
    return false;
  }
  if (format === "pptx" && target.closest("aside")) {
    return false;
  }
  return true;
}

/** PPTX 右键前是否可安全补发左键激活画布（存在文本选区或缺少几何命中 API 时不补发） */
export function canActivatePptxCanvasOnRightClick(
  api: unknown,
  activeSelection: { format?: string; target?: string } | null,
  target: Element | null,
): boolean {
  if (target && target.closest("input, textarea, [contenteditable='true'], aside")) {
    return false;
  }
  if (activeSelection?.format === "pptx" && activeSelection.target === "text") {
    return false;
  }
  return typeof (api as { getPositionAtPoint?: unknown } | null)?.getPositionAtPoint === "function";
}

/** DOCX 单段落选区删除：引擎右键菜单的 delete 未暴露为命令，用编辑批处理实现 */
export async function deleteDocxSelection(api: any): Promise<string | null> {
  try {
    const info = await api?.readSelectionInfo?.();
    const selected = typeof info?.selectedText === "string" ? info.selectedText : "";
    if (!info?.paraId || !selected) {
      return "请先选中要删除的内容";
    }
    if (selected.includes("\n")) {
      return "暂不支持跨段落删除，请使用键盘删除";
    }
    const paragraphText = typeof info.paragraphText === "string" ? info.paragraphText : "";
    const before = typeof info.before === "string" ? info.before : "";
    let start = -1;
    if (paragraphText && before && paragraphText.startsWith(before + selected)) {
      start = before.length;
    } else if (paragraphText) {
      start = paragraphText.indexOf(selected);
    }
    if (start < 0) {
      return "无法定位当前选区，请使用键盘删除";
    }
    const read = await api.readParagraphs({ view: "accepted" });
    if (!read?.ok) {
      return read?.failure?.message ?? "读取文档版本失败";
    }
    const paragraph = (
      (read.paragraphs ?? []) as Array<{ paraId?: string; story?: string }>
    ).find((item) => item.paraId === info.paraId);
    const story = paragraph?.story || "body";
    const result = await api.applyEdits({
      expectVersion: read.version,
      steps: [
        {
          op: "deleteText",
          target: {
            kind: "range",
            story,
            start: { paraId: info.paraId, offset: start },
            end: { paraId: info.paraId, offset: start + selected.length },
            view: "accepted",
          },
        },
      ],
    });
    if (!result?.ok) {
      return result?.failure?.message ?? "删除失败";
    }
    return null;
  } catch (error) {
    return commandErrorMessage(null, error);
  }
}

/** 读取并校验当前 DOCX 选区作为批注目标，返回目标或错误消息 */
export async function readDocxCommentTarget(
  api: any,
): Promise<{ target: DocxCommentTarget } | { error: string }> {
  try {
    const info = await api?.readSelectionInfo?.();
    const selected = typeof info?.selectedText === "string" ? info.selectedText.trim() : "";
    if (!info?.paraId || !selected) {
      return { error: "请先选中要批注的文本" };
    }
    return { target: { paraId: info.paraId, search: selected } };
  } catch (error) {
    return { error: commandErrorMessage(null, error) ?? "添加批注失败" };
  }
}

/** 向当前 DOCX 提交批注，成功返回 null，失败返回错误消息 */
export async function submitDocxComment(
  api: any,
  target: DocxCommentTarget,
  text: string,
): Promise<string | null> {
  try {
    const result = await api?.insertComment?.({
      paraId: target.paraId,
      text,
      author: "Runfold Agent",
      ...(target.search ? { search: target.search } : {}),
    });
    if (result === null || result === undefined) {
      return "当前文档不支持添加批注";
    }
    return null;
  } catch (error) {
    return commandErrorMessage(null, error) ?? "添加批注失败";
  }
}
