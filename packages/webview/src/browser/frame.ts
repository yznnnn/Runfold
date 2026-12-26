export interface FrameSize {
  width: number;
  height: number;
}

export interface PendingFrame {
  image: string;
  width: number;
  height: number;
  seq: number;
  mime?: string;
}

export interface Letterbox {
  scale: number;
  drawWidth: number;
  drawHeight: number;
  offsetX: number;
  offsetY: number;
}

/** 计算画布内按比例居中的绘制区域（letterbox），绘制、坐标映射与动作标记共用 */
export function computeLetterbox(
  containerWidth: number,
  containerHeight: number,
  frameSize: FrameSize | null,
): Letterbox | null {
  if (containerWidth <= 0 || containerHeight <= 0) {
    return null;
  }
  const logicalWidth = frameSize && frameSize.width > 0 ? frameSize.width : containerWidth;
  const logicalHeight = frameSize && frameSize.height > 0 ? frameSize.height : containerHeight;
  const scale = Math.min(containerWidth / logicalWidth, containerHeight / logicalHeight);
  if (scale <= 0) {
    return null;
  }
  const drawWidth = logicalWidth * scale;
  const drawHeight = logicalHeight * scale;
  return {
    scale,
    drawWidth,
    drawHeight,
    offsetX: (containerWidth - drawWidth) / 2,
    offsetY: (containerHeight - drawHeight) / 2,
  };
}

export function closeBitmap(source: CanvasImageSource | null): void {
  if (!source || !("close" in source)) {
    return;
  }
  const close = (source as ImageBitmap).close;
  if (typeof close === "function") {
    try {
      close.call(source);
    } catch {
      // 忽略已释放的位图
    }
  }
}

export async function decodeBase64Image(
  base64: string,
  mime = "image/jpeg",
): Promise<CanvasImageSource> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mime });
  if (typeof createImageBitmap === "function") {
    return await createImageBitmap(blob);
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("frame decode failed"));
      image.src = url;
    });
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}
