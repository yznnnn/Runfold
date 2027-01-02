import {
  computeLetterbox,
  mapClientPointToFrame,
  type FrameSize,
  type Letterbox,
} from "../shared/frame-canvas";

export type Size = FrameSize;
export type { Letterbox };

/** 计算 canvas 内等比居中的绘制矩形 */
export function computeComputerLetterbox(
  containerWidth: number,
  containerHeight: number,
  frame: Size | null,
): Letterbox | null {
  return computeLetterbox(containerWidth, containerHeight, frame);
}

/**
 * 把 Webview 鼠标 clientX/clientY 映射为最新帧图片像素坐标（供宿主换算到桌面原生坐标）。
 * 与 DPR 无关：clientX 与 getBoundingClientRect 同为 CSS 像素；无有效帧时返回 null。
 */
export function mapClientPointToImage(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  frame: Size | null,
): { x: number; y: number } | null {
  return mapClientPointToFrame(clientX, clientY, rect, frame, { requireFrame: true });
}
