export const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

const MIN_VIEWPORT_WIDTH = 360;
const MAX_VIEWPORT_WIDTH = 1400;
const MIN_VIEWPORT_HEIGHT = 240;
const MAX_VIEWPORT_HEIGHT = 1000;
const MIN_DEVICE_SCALE_FACTOR = 1;
const MAX_DEVICE_SCALE_FACTOR = 2;

export interface ViewportSize {
  width: number;
  height: number;
}

/** 把容器上报的 DPR 归一化到 1–2，非法或缺失时回退 1 */
export function normalizeDeviceScaleFactor(dpr: number | undefined): number {
  if (typeof dpr !== "number" || !Number.isFinite(dpr) || dpr <= 0) {
    return MIN_DEVICE_SCALE_FACTOR;
  }
  return Math.min(MAX_DEVICE_SCALE_FACTOR, Math.max(MIN_DEVICE_SCALE_FACTOR, dpr));
}

/**
 * 把投影容器尺寸换算为浏览器逻辑视口：
 * 触发上下限夹取时保持容器的宽高比等比缩放，使投影帧与容器等比，
 * 画布铺满容器而不出现 letterbox 黑边。
 */
export function fitViewportSize(width: number, height: number): ViewportSize {
  const w = Number.isFinite(width) && width > 0 ? Math.max(1, Math.round(width)) : DEFAULT_VIEWPORT.width;
  const h =
    Number.isFinite(height) && height > 0 ? Math.max(1, Math.round(height)) : DEFAULT_VIEWPORT.height;
  const upper = Math.min(1, MAX_VIEWPORT_WIDTH / w, MAX_VIEWPORT_HEIGHT / h);
  const lower = Math.max(MIN_VIEWPORT_WIDTH / w, MIN_VIEWPORT_HEIGHT / h);
  let scale = Math.max(upper, lower);
  if (scale > MAX_VIEWPORT_WIDTH / w || scale > MAX_VIEWPORT_HEIGHT / h) {
    // 容器极端宽高比时下限与上限冲突，优先守住上限
    scale = Math.min(MAX_VIEWPORT_WIDTH / w, MAX_VIEWPORT_HEIGHT / h);
  }
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}
