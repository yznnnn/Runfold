export type VisualBbox = [left: number, top: number, right: number, bottom: number];

export interface VisualHeaderMeta {
  bbox: VisualBbox;
  height: number;
}

/** JSXGraph 原生 boundingbox 顺序：左、上、右、下 */
export const DEFAULT_VISUAL_BBOX: VisualBbox = [-5, 5, 5, -5];
export const DEFAULT_VISUAL_HEIGHT = 360;
export const MIN_VISUAL_HEIGHT = 120;
export const MAX_VISUAL_HEIGHT = 720;

const BBOX_LINE = /^\s*\/\/\s*@bbox\s*\[([^\]]*)\]\s*$/i;
const HEIGHT_LINE = /^\s*\/\/\s*@height\s+([+-]?\d+(?:\.\d+)?)\s*$/i;

function normalizeBbox(values: number[]): VisualBbox | null {
  if (values.length !== 4 || values.some((value) => !Number.isFinite(value))) {
    return null;
  }
  let [left, top, right, bottom] = values as VisualBbox;
  if (left > right) {
    [left, right] = [right, left];
  }
  if (top < bottom) {
    [top, bottom] = [bottom, top];
  }
  if (left === right || top === bottom) {
    return null;
  }
  return [left, top, right, bottom];
}

function clampHeight(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_VISUAL_HEIGHT;
  }
  return Math.round(Math.min(MAX_VISUAL_HEIGHT, Math.max(MIN_VISUAL_HEIGHT, value)));
}

/** 解析 JSXGraph 代码头部的 @bbox / @height 注释指令，并做边界与范围纠偏 */
export function parseHeaderMeta(code: string): VisualHeaderMeta {
  let bbox: VisualBbox = [...DEFAULT_VISUAL_BBOX];
  let height = DEFAULT_VISUAL_HEIGHT;
  let bboxFound = false;
  let heightFound = false;

  for (const line of code.split(/\r?\n/)) {
    if (!bboxFound) {
      const match = BBOX_LINE.exec(line);
      if (match) {
        const parsed = normalizeBbox(
          match[1]!
            .split(",")
            .map((part) => Number(part.trim())),
        );
        if (parsed) {
          bbox = parsed;
          bboxFound = true;
        }
      }
    }
    if (!heightFound) {
      const match = HEIGHT_LINE.exec(line);
      if (match) {
        height = clampHeight(Number(match[1]));
        heightFound = true;
      }
    }
    if (bboxFound && heightFound) {
      break;
    }
  }

  return { bbox, height };
}
