import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { browserApi } from "./browserApi";
import {
  closeBitmap,
  computeLetterbox,
  decodeBase64Image,
  type FrameSize,
  type PendingFrame,
} from "./frame";

const MIN_CONTAINER_SIDE = 40;
const RESIZE_DEBOUNCE_MS = 150;

export interface FrameRenderer {
  dims: FrameSize;
  frameSize: FrameSize | null;
  hasFrame: boolean;
  pushFrame(frame: PendingFrame): void;
  clearFrame(): void;
  mapPointer(clientX: number, clientY: number): { x: number; y: number } | null;
}

/**
 * 浏览器画面渲染：latest-wins 帧解码队列、立即解码并直接绘制到 Canvas、
 * 容器尺寸与 DPR 监听上报，并提供浏览器坐标到页面逻辑坐标的映射。
 */
export function useFrameRenderer(
  stageRef: RefObject<HTMLDivElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
): FrameRenderer {
  const [dims, setDims] = useState({ width: 0, height: 0 });
  const [frameSize, setFrameSize] = useState<FrameSize | null>(null);
  const [hasFrame, setHasFrame] = useState(false);

  const bitmapRef = useRef<CanvasImageSource | null>(null);
  const pendingFrameRef = useRef<PendingFrame | null>(null);
  const decodingRef = useRef(false);
  const dimsRef = useRef({ width: 0, height: 0 });
  const dprRef = useRef(1);
  const frameSizeRef = useRef<FrameSize | null>(null);
  const decodeGenerationRef = useRef(0);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const backgroundRef = useRef("#1e1e1e");

  const drawBitmap = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const { width: cw, height: ch } = dimsRef.current;
    const box = computeLetterbox(cw, ch, frameSizeRef.current);
    if (!box) {
      return;
    }
    const dpr = dprRef.current || 1;
    const targetWidth = Math.max(1, Math.round(cw * dpr));
    const targetHeight = Math.max(1, Math.round(ch * dpr));
    // 仅在尺寸或 DPR 变化时重建后备缓冲，避免每帧清空画布与重新分配
    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }
    let ctx = ctxRef.current;
    if (!ctx || ctx.canvas !== canvas) {
      ctx = canvas.getContext("2d");
      ctxRef.current = ctx;
    }
    if (!ctx) {
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 背景色在容器尺寸/DPR 变化时刷新并缓存，避免每帧读取计算样式触发布局查询
    ctx.fillStyle = backgroundRef.current;
    ctx.fillRect(0, 0, cw, ch);
    const source = bitmapRef.current;
    if (!source) {
      return;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, box.offsetX, box.offsetY, box.drawWidth, box.drawHeight);
  }, [canvasRef]);

  const pumpFrames = useCallback(async () => {
    if (decodingRef.current) {
      return;
    }
    decodingRef.current = true;
    try {
      while (pendingFrameRef.current) {
        const frame = pendingFrameRef.current;
        pendingFrameRef.current = null;
        const generation = decodeGenerationRef.current;
        let bitmap: CanvasImageSource;
        try {
          bitmap = await decodeBase64Image(frame.image, frame.mime);
        } catch {
          // 单帧解码失败直接忽略，继续处理待绘制帧
          continue;
        }
        if (generation !== decodeGenerationRef.current) {
          closeBitmap(bitmap);
          continue;
        }
        const previous = bitmapRef.current;
        bitmapRef.current = bitmap;
        closeBitmap(previous);
        const size = { width: frame.width, height: frame.height };
        const previousSize = frameSizeRef.current;
        frameSizeRef.current = size;
        if (
          !previousSize ||
          previousSize.width !== size.width ||
          previousSize.height !== size.height
        ) {
          setFrameSize(size);
        }
        setHasFrame(true);
        drawBitmap();
      }
    } finally {
      decodingRef.current = false;
    }
  }, [drawBitmap]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    let resizeTimer: number | undefined;
    let lastSent: { width: number; height: number; dpr: number } | null = null;

    const reportResize = (width: number, height: number, dpr: number) => {
      if (width < MIN_CONTAINER_SIDE || height < MIN_CONTAINER_SIDE) {
        return;
      }
      const send = () => {
        lastSent = { width, height, dpr };
        browserApi.postMessage({ type: "resize", width, height, dpr });
      };
      if (!lastSent) {
        send();
        return;
      }
      const sameSize =
        Math.abs(lastSent.width - width) < 2 && Math.abs(lastSent.height - height) < 2;
      const sameDpr = Math.abs(lastSent.dpr - dpr) < 0.01;
      if (sameSize && sameDpr) {
        return;
      }
      if (resizeTimer !== undefined) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(send, RESIZE_DEBOUNCE_MS);
    };

    const update = () => {
      const rect = stage.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      const dpr = window.devicePixelRatio || 1;
      const background = window
        .getComputedStyle(document.body)
        .getPropertyValue("--vscode-editor-background")
        .trim();
      if (background) {
        backgroundRef.current = background;
      }
      dimsRef.current = { width, height };
      dprRef.current = dpr;
      setDims((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      reportResize(width, height, dpr);
      drawBitmap();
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
    };
  }, [drawBitmap, stageRef]);

  const pushFrame = useCallback(
    (frame: PendingFrame) => {
      // latest-wins：只保留最新待解码帧；到达即解码，不再等待 rAF
      pendingFrameRef.current = frame;
      void pumpFrames();
    },
    [pumpFrames],
  );

  const clearFrame = useCallback(() => {
    decodeGenerationRef.current += 1;
    pendingFrameRef.current = null;
    const old = bitmapRef.current;
    bitmapRef.current = null;
    closeBitmap(old);
    frameSizeRef.current = null;
    setFrameSize(null);
    setHasFrame(false);
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
  }, [canvasRef]);

  useEffect(() => {
    return () => {
      decodeGenerationRef.current += 1;
      closeBitmap(bitmapRef.current);
      bitmapRef.current = null;
    };
  }, []);

  const mapPointer = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const stage = stageRef.current;
      if (!stage) {
        return null;
      }
      const rect = stage.getBoundingClientRect();
      const box = computeLetterbox(rect.width, rect.height, frameSizeRef.current);
      if (!box) {
        return null;
      }
      const logicalWidth = frameSizeRef.current?.width || rect.width;
      const logicalHeight = frameSizeRef.current?.height || rect.height;
      const x = (clientX - rect.left - box.offsetX) / box.scale;
      const y = (clientY - rect.top - box.offsetY) / box.scale;
      return {
        x: Math.max(0, Math.min(logicalWidth, x)),
        y: Math.max(0, Math.min(logicalHeight, y)),
      };
    },
    [stageRef],
  );

  return { dims, frameSize, hasFrame, pushFrame, clearFrame, mapPointer };
}
