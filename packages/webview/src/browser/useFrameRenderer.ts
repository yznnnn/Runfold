import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { browserApi } from "./browserApi";
import {
  closeBitmap,
  computeLetterbox,
  decodeBase64Jpeg,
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
 * 浏览器画面渲染：latest-wins 帧解码队列、rAF 合批绘制、容器尺寸监听与上报，
 * 并提供浏览器坐标到页面逻辑坐标的映射。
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
  const rafRef = useRef<number | null>(null);
  const dimsRef = useRef({ width: 0, height: 0 });
  const frameSizeRef = useRef<FrameSize | null>(null);
  const decodeGenerationRef = useRef(0);
  const schedulePumpRef = useRef<() => void>(() => undefined);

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
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const background =
      window
        .getComputedStyle(document.body)
        .getPropertyValue("--vscode-editor-background")
        .trim() || "#1e1e1e";
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, cw, ch);
    const source = bitmapRef.current;
    if (!source) {
      return;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(source, box.offsetX, box.offsetY, box.drawWidth, box.drawHeight);
  }, [canvasRef]);

  const pumpFrames = useCallback(async () => {
    if (decodingRef.current) {
      return;
    }
    const frame = pendingFrameRef.current;
    if (!frame) {
      return;
    }
    pendingFrameRef.current = null;
    decodingRef.current = true;
    const generation = decodeGenerationRef.current;
    try {
      const bitmap = await decodeBase64Jpeg(frame.image);
      if (generation !== decodeGenerationRef.current) {
        closeBitmap(bitmap);
        decodingRef.current = false;
        return;
      }
      if (pendingFrameRef.current) {
        // 解码期间已到达更新帧，直接丢弃旧帧，优先保证最新画面
        closeBitmap(bitmap);
        decodingRef.current = false;
        schedulePumpRef.current();
        return;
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
    } catch {
      // 单帧解码失败直接忽略，等待下一帧
    } finally {
      decodingRef.current = false;
    }
    if (pendingFrameRef.current) {
      schedulePumpRef.current();
    }
  }, [drawBitmap]);

  schedulePumpRef.current = useCallback(() => {
    if (rafRef.current !== null) {
      return;
    }
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      void pumpFrames();
    });
  }, [pumpFrames]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    let resizeTimer: number | undefined;
    let lastSent: { width: number; height: number } | null = null;

    const reportResize = (width: number, height: number) => {
      if (width < MIN_CONTAINER_SIDE || height < MIN_CONTAINER_SIDE) {
        return;
      }
      if (
        lastSent &&
        Math.abs(lastSent.width - width) < 2 &&
        Math.abs(lastSent.height - height) < 2
      ) {
        return;
      }
      const send = () => {
        lastSent = { width, height };
        browserApi.postMessage({ type: "resize", width, height });
      };
      if (!lastSent) {
        send();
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
      dimsRef.current = { width, height };
      setDims((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      reportResize(width, height);
      drawBitmap();
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(stage);
    return () => {
      observer.disconnect();
      if (resizeTimer !== undefined) {
        window.clearTimeout(resizeTimer);
      }
    };
  }, [drawBitmap, stageRef]);

  const pushFrame = useCallback((frame: PendingFrame) => {
    // latest-wins：只保留最新待解码帧
    pendingFrameRef.current = frame;
    schedulePumpRef.current();
  }, []);

  const clearFrame = useCallback(() => {
    decodeGenerationRef.current += 1;
    pendingFrameRef.current = null;
    decodingRef.current = false;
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
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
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
