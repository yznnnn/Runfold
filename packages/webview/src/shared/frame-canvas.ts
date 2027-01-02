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

const MIN_CONTAINER_SIDE = 40;
const RESIZE_DEBOUNCE_MS = 150;

/** 计算容器内按比例居中的绘制区域（letterbox），绘制与坐标映射共用 */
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

/** 把 clientX/clientY 映射为帧像素坐标；requireFrame 为 true 时无帧返回 null，否则退化为容器坐标 */
export function mapClientPointToFrame(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  frameSize: FrameSize | null,
  options?: { requireFrame?: boolean },
): { x: number; y: number } | null {
  if (options?.requireFrame && (!frameSize || frameSize.width <= 0 || frameSize.height <= 0)) {
    return null;
  }
  const box = computeLetterbox(rect.width, rect.height, frameSize);
  if (!box) {
    return null;
  }
  const logicalWidth = frameSize?.width || rect.width;
  const logicalHeight = frameSize?.height || rect.height;
  const x = (clientX - rect.left - box.offsetX) / box.scale;
  const y = (clientY - rect.top - box.offsetY) / box.scale;
  return {
    x: Math.max(0, Math.min(logicalWidth, x)),
    y: Math.max(0, Math.min(logicalHeight, y)),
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

export interface FrameCanvasOptions {
  canvas: () => HTMLCanvasElement | null;
  /** 每次视口尺寸变化立即触发（同步本地 dims） */
  onViewportChange?: (info: { width: number; height: number; dpr: number }) => void;
  /** 按防抖与阈值过滤后的尺寸上报（通知宿主调整远端视口） */
  onResize?: (info: { width: number; height: number; dpr: number }) => void;
  onFrameStateChange?: (state: { frameSize: FrameSize | null; hasFrame: boolean }) => void;
  /** 无首帧时是否仍允许指针映射（Browser 允许退化为容器坐标，Computer 需要真实帧尺寸） */
  requireFrameForPointer?: boolean;
  /** 缩放接近 1:1 物理像素（±6%）时关闭平滑插值，保证文字像素级锐利 */
  pixelSharpness?: boolean;
  /** 画布背景对应的 CSS 变量名（按优先级依次尝试） */
  backgroundVariables?: readonly string[];
}

/**
 * 纯 TS 远端帧画布渲染控制器：latest-wins 解码队列、DPR 缓冲复用、
 * ResizeObserver 防抖上报与指针坐标映射，供 Browser / Computer 两个 Webview 共用。
 */
export class FrameCanvasRenderer {
  private readonly options: FrameCanvasOptions;
  private bitmap: CanvasImageSource | null = null;
  private pendingFrame: PendingFrame | null = null;
  private decoding = false;
  private dims: FrameSize = { width: 0, height: 0 };
  private dpr = 1;
  private frameSize: FrameSize | null = null;
  private generation = 0;
  private ctx: CanvasRenderingContext2D | null = null;
  private background = "#1e1e1e";
  private stage: HTMLElement | null = null;

  constructor(options: FrameCanvasOptions) {
    this.options = options;
  }

  attach(stage: HTMLElement): () => void {
    this.stage = stage;
    let resizeTimer: number | undefined;
    let lastSent: { width: number; height: number; dpr: number } | null = null;

    const sendResize = (width: number, height: number, dpr: number) => {
      lastSent = { width, height, dpr };
      this.options.onResize?.({ width, height, dpr });
    };

    const update = () => {
      const rect = stage.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      const dpr = window.devicePixelRatio || 1;
      const bodyStyle = window.getComputedStyle(document.body);
      for (const name of this.options.backgroundVariables ?? ["--vscode-editor-background"]) {
        const value = bodyStyle.getPropertyValue(name).trim();
        if (value) {
          this.background = value;
          break;
        }
      }
      this.dims = { width, height };
      this.dpr = dpr;
      this.options.onViewportChange?.({ width, height, dpr });

      if (width >= MIN_CONTAINER_SIDE && height >= MIN_CONTAINER_SIDE) {
        if (!lastSent) {
          sendResize(width, height, dpr);
        } else {
          const sameSize =
            Math.abs(lastSent.width - width) < 2 && Math.abs(lastSent.height - height) < 2;
          const sameDpr = Math.abs(lastSent.dpr - dpr) < 0.01;
          if (!sameSize || !sameDpr) {
            if (resizeTimer !== undefined) {
              window.clearTimeout(resizeTimer);
            }
            resizeTimer = window.setTimeout(() => {
              resizeTimer = undefined;
              sendResize(width, height, dpr);
            }, RESIZE_DEBOUNCE_MS);
          }
        }
      }
      this.draw();
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(stage);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      if (resizeTimer !== undefined) {
        window.clearTimeout(resizeTimer);
      }
      if (this.stage === stage) {
        this.stage = null;
      }
    };
  }

  pushFrame(frame: PendingFrame): void {
    this.pendingFrame = frame;
    void this.pumpFrames();
  }

  clearFrame(): void {
    this.generation += 1;
    this.pendingFrame = null;
    closeBitmap(this.bitmap);
    this.bitmap = null;
    this.setFrameState(null, false);
    const canvas = this.options.canvas();
    if (canvas) {
      canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  dispose(): void {
    this.generation += 1;
    this.pendingFrame = null;
    closeBitmap(this.bitmap);
    this.bitmap = null;
  }

  mapPointer(clientX: number, clientY: number): { x: number; y: number } | null {
    if (!this.stage) {
      return null;
    }
    return mapClientPointToFrame(
      clientX,
      clientY,
      this.stage.getBoundingClientRect(),
      this.frameSize,
      { requireFrame: this.options.requireFrameForPointer },
    );
  }

  private setFrameState(frameSize: FrameSize | null, hasFrame: boolean): void {
    this.frameSize = frameSize;
    this.options.onFrameStateChange?.({ frameSize, hasFrame });
  }

  private draw(): void {
    const canvas = this.options.canvas();
    if (!canvas) {
      return;
    }
    const { width: cw, height: ch } = this.dims;
    const box = computeLetterbox(cw, ch, this.frameSize);
    if (!box) {
      return;
    }
    const dpr = this.dpr || 1;
    const targetWidth = Math.max(1, Math.round(cw * dpr));
    const targetHeight = Math.max(1, Math.round(ch * dpr));
    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }
    let ctx = this.ctx;
    if (!ctx || ctx.canvas !== canvas) {
      ctx = canvas.getContext("2d");
      this.ctx = ctx;
    }
    if (!ctx) {
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.background;
    ctx.fillRect(0, 0, cw, ch);
    const source = this.bitmap;
    if (!source) {
      return;
    }
    let smooth = true;
    if (this.options.pixelSharpness) {
      const sourceWidth = "width" in source && typeof source.width === "number" ? source.width : 0;
      const backingDrawWidth = box.drawWidth * dpr;
      const nearOneToOne =
        sourceWidth > 0 && Math.abs(backingDrawWidth / sourceWidth - 1) <= 0.06;
      smooth = !nearOneToOne;
    }
    ctx.imageSmoothingEnabled = smooth;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, box.offsetX, box.offsetY, box.drawWidth, box.drawHeight);
  }

  private async pumpFrames(): Promise<void> {
    if (this.decoding) {
      return;
    }
    this.decoding = true;
    try {
      while (this.pendingFrame) {
        const frame = this.pendingFrame;
        this.pendingFrame = null;
        const generation = this.generation;
        let bitmap: CanvasImageSource;
        try {
          bitmap = await decodeBase64Image(frame.image, frame.mime);
        } catch {
          continue;
        }
        if (generation !== this.generation) {
          closeBitmap(bitmap);
          continue;
        }
        const previous = this.bitmap;
        this.bitmap = bitmap;
        closeBitmap(previous);
        const nextSize = { width: frame.width, height: frame.height };
        const previousSize = this.frameSize;
        const sizeChanged =
          !previousSize ||
          previousSize.width !== nextSize.width ||
          previousSize.height !== nextSize.height;
        this.frameSize = nextSize;
        if (sizeChanged) {
          this.options.onFrameStateChange?.({ frameSize: nextSize, hasFrame: true });
        }
        this.draw();
      }
    } finally {
      this.decoding = false;
    }
  }
}
