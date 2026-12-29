export interface Size {
  width: number;
  height: number;
}

export interface Letterbox {
  scale: number;
  drawWidth: number;
  drawHeight: number;
  offsetX: number;
  offsetY: number;
}

/** 计算 canvas 内等比居中的绘制矩形 */
export function computeComputerLetterbox(
  containerWidth: number,
  containerHeight: number,
  frame: Size | null,
): Letterbox | null {
  if (containerWidth <= 0 || containerHeight <= 0) {
    return null;
  }
  const logicalW = frame && frame.width > 0 ? frame.width : containerWidth;
  const logicalH = frame && frame.height > 0 ? frame.height : containerHeight;
  const scale = Math.min(containerWidth / logicalW, containerHeight / logicalH);
  if (scale <= 0) {
    return null;
  }
  const drawWidth = logicalW * scale;
  const drawHeight = logicalH * scale;
  return {
    scale,
    drawWidth,
    drawHeight,
    offsetX: (containerWidth - drawWidth) / 2,
    offsetY: (containerHeight - drawHeight) / 2,
  };
}

/**
 * 把 Webview 鼠标 clientX/clientY 映射为最新帧图片像素坐标（供宿主换算到桌面原生坐标）。
 * 与 DPR 无关：clientX 与 getBoundingClientRect 同为 CSS 像素。
 */
export function mapClientPointToImage(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  frame: Size | null,
): { x: number; y: number } | null {
  if (!frame || frame.width <= 0 || frame.height <= 0) {
    return null;
  }
  const box = computeComputerLetterbox(rect.width, rect.height, frame);
  if (!box) {
    return null;
  }
  const rawX = (clientX - rect.left - box.offsetX) / box.scale;
  const rawY = (clientY - rect.top - box.offsetY) / box.scale;
  return {
    x: Math.max(0, Math.min(frame.width, rawX)),
    y: Math.max(0, Math.min(frame.height, rawY)),
  };
}
