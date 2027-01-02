import type { OfficeFormat } from "@runfold/protocol";
import type { CommandStateLike } from "./commands";

export const TOOLBAR_COMMAND_IDS: Record<OfficeFormat, readonly string[]> = {
  docx: ["undo", "redo", "bold", "italic", "underline", "strikethrough", "zoom"],
  xlsx: ["undo", "redo", "bold", "italic", "strikethrough", "zoom"],
  pptx: [
    "undo",
    "redo",
    "bold",
    "italic",
    "underline",
    "insertSlide",
    "deleteSlide",
    "slideshow",
    "zoom",
  ],
};

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 5;
export const ZOOM_STEP = 0.1;

export function clampZoom(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, rounded));
}

export interface ZoomViewModel {
  label: string;
  enabled: boolean;
  outScale: number;
  inScale: number;
  resetScale: number | "fit";
  canZoomOut: boolean;
  canZoomIn: boolean;
}

/** 从引擎 zoom 命令状态推导缩放显示与步进目标（纯函数） */
export function describeZoom(
  format: OfficeFormat,
  zoomState: CommandStateLike | undefined,
): ZoomViewModel {
  const zoomEnabled = zoomState?.enabled === true;
  const zoomValue = zoomState?.value;
  const numericScale = typeof zoomValue === "number" ? zoomValue : null;
  const pptxFit = format === "pptx" && zoomValue === "fit";
  const label =
    pptxFit || (format === "pptx" && numericScale === null)
      ? "适应"
      : numericScale !== null
        ? `${Math.round(numericScale * 100)}%`
        : "100%";
  const outScale =
    numericScale !== null ? clampZoom(numericScale - ZOOM_STEP) : pptxFit ? 0.75 : 0.9;
  const inScale =
    numericScale !== null ? clampZoom(numericScale + ZOOM_STEP) : pptxFit ? 1 : 1.1;
  return {
    label,
    enabled: zoomEnabled,
    outScale,
    inScale,
    resetScale: format === "pptx" ? "fit" : 1,
    canZoomOut: zoomEnabled && outScale > ZOOM_MIN,
    canZoomIn: zoomEnabled && inScale < ZOOM_MAX,
  };
}
