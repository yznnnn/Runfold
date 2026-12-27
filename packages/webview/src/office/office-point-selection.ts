import type { OfficeFormat } from "@runfold/protocol";
import { selectPptxElementAtPoint, selectXlsxCellAtPoint } from "./office-selection";

interface DocxSelectionInfoLike {
  paraId?: string;
  before?: string;
  selectedText?: string;
}

interface DocxPointHitLike {
  target?: {
    kind?: string;
    start?: { paraId?: string; offset?: number };
  };
}

export function dispatchPointerClick(clientX: number, clientY: number): void {
  const target = document.elementFromPoint(clientX, clientY);
  if (!target) {
    return;
  }
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX,
    clientY,
    button: 0,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
  };
  target.dispatchEvent(new PointerEvent("pointerdown", { ...base, buttons: 1 }));
  target.dispatchEvent(new MouseEvent("mousedown", { ...base, buttons: 1 }));
  target.dispatchEvent(new PointerEvent("pointerup", { ...base, buttons: 0 }));
  target.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0 }));
}

/**
 * DOCX 右键点在已有单段文本选区内时保留原选区；否则通过官方命中测试后，
 * 在命中点触发一次原生指针序列，让引擎按自身逻辑把光标/选区移动到点击位置。
 */
async function selectDocxAtPoint(api: any, clientX: number, clientY: number): Promise<void> {
  let hit: DocxPointHitLike | null = null;
  try {
    hit = (await api?.readPositionAtPoint?.(clientX, clientY)) ?? null;
  } catch {
    hit = null;
  }
  let info: DocxSelectionInfoLike | null = null;
  try {
    info = (await api?.readSelectionInfo?.()) ?? null;
  } catch {
    info = null;
  }
  const selectedText = typeof info?.selectedText === "string" ? info.selectedText : "";
  const hitStart = hit?.target?.kind === "range" ? hit.target.start : undefined;
  if (
    selectedText &&
    !selectedText.includes("\n") &&
    hitStart?.paraId &&
    hitStart.paraId === info?.paraId &&
    typeof hitStart.offset === "number"
  ) {
    const start = typeof info?.before === "string" ? info.before.length : -1;
    if (start >= 0 && hitStart.offset >= start && hitStart.offset <= start + selectedText.length) {
      return;
    }
  }
  dispatchPointerClick(clientX, clientY);
  try {
    api?.focus?.();
  } catch {
    // 忽略焦点调用失败
  }
}

export async function selectAtPoint(
  api: unknown,
  format: OfficeFormat,
  clientX: number,
  clientY: number,
): Promise<boolean> {
  if (format === "xlsx") {
    return selectXlsxCellAtPoint(api, clientX, clientY);
  }
  if (format === "pptx") {
    // 返回值表示插件几何命中测试是否找到文本/形状。首次右键时画布刚被指针序列
    // 激活，几何索引可能要到下一帧才更新，短暂重试几次。
    let hit = await selectPptxElementAtPoint(api, clientX, clientY);
    for (let attempt = 0; !hit && attempt < 5; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      hit = await selectPptxElementAtPoint(api, clientX, clientY);
    }
    return hit;
  }
  await selectDocxAtPoint(api, clientX, clientY);
  return true;
}
