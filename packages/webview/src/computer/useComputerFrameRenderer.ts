import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { closeBitmap, decodeBase64Image, type PendingFrame } from "../browser/frame";
import { computerApi } from "./computerApi";
import {
  computeComputerLetterbox,
  mapClientPointToImage,
  type Size,
} from "./geometry";

const MIN_CONTAINER_SIDE = 40;
const RESIZE_DEBOUNCE_MS = 150;

export interface ComputerFrameRenderer {
  dims: Size;
  frameSize: Size | null;
  hasFrame: boolean;
  pushFrame(frame: PendingFrame): void;
  clearFrame(): void;
  mapPointer(clientX: number, clientY: number): { x: number; y: number } | null;
}

/** 电脑投影帧渲染：latest-wins 解码队列 + 后备缓冲复用 + 帧图片像素坐标映射 */
export function useComputerFrameRenderer(
  stageRef: RefObject<HTMLDivElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
): ComputerFrameRenderer {
  const [dims, setDims] = useState<Size>({ width: 0, height: 0 });
  const [frameSize, setFrameSize] = useState<Size | null>(null);
  const [hasFrame, setHasFrame] = useState(false);

  const bitmapRef = useRef<CanvasImageSource | null>(null);
  const pendingFrameRef = useRef<PendingFrame | null>(null);
  const decodingRef = useRef(false);
  const dimsRef = useRef<Size>({ width: 0, height: 0 });
  const dprRef = useRef(1);
  const frameSizeRef = useRef<Size | null>(null);
  const decodeGenerationRef = useRef(0);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const backgroundRef = useRef("#1e1e1e");

  const drawBitmap = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { width: cw, height: ch } = dimsRef.current;
    const box = computeComputerLetterbox(cw, ch, frameSizeRef.current);
    if (!box) return;
    const dpr = dprRef.current || 1;
    const targetW = Math.max(1, Math.round(cw * dpr));
    const targetH = Math.max(1, Math.round(ch * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    let ctx = ctxRef.current;
    if (!ctx || ctx.canvas !== canvas) {
      ctx = canvas.getContext("2d");
      ctxRef.current = ctx;
    }
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = backgroundRef.current;
    ctx.fillRect(0, 0, cw, ch);
    const source = bitmapRef.current;
    if (!source) return;
    // 自适应帧宽贴近画布物理像素时（±6% 内）关闭平滑插值，文字像素级锐利
    const sourceWidth = "width" in source && typeof source.width === "number" ? source.width : 0;
    const backingDrawWidth = box.drawWidth * dpr;
    const nearOneToOne =
      sourceWidth > 0 && Math.abs(backingDrawWidth / sourceWidth - 1) <= 0.06;
    ctx.imageSmoothingEnabled = !nearOneToOne;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, box.offsetX, box.offsetY, box.drawWidth, box.drawHeight);
  }, [canvasRef]);

  const pumpFrames = useCallback(async () => {
    if (decodingRef.current) return;
    decodingRef.current = true;
    try {
      while (pendingFrameRef.current) {
        const frame = pendingFrameRef.current;
        pendingFrameRef.current = null;
        const generation = decodeGenerationRef.current;
        let bitmap: CanvasImageSource;
        try {
          bitmap = await decodeBase64Image(frame.image, frame.mime ?? "image/jpeg");
        } catch {
          continue;
        }
        if (generation !== decodeGenerationRef.current) {
          closeBitmap(bitmap);
          continue;
        }
        closeBitmap(bitmapRef.current);
        bitmapRef.current = bitmap;
        const size = { width: frame.width, height: frame.height };
        const prev = frameSizeRef.current;
        frameSizeRef.current = size;
        if (!prev || prev.width !== size.width || prev.height !== size.height) {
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
    if (!stage) return;
    let resizeTimer: number | undefined;
    let lastSent: { width: number; height: number; dpr: number } | null = null;

    const reportResize = (width: number, height: number, dpr: number) => {
      if (width < MIN_CONTAINER_SIDE || height < MIN_CONTAINER_SIDE) return;
      const send = () => {
        lastSent = { width, height, dpr };
        computerApi.postMessage({ type: "resize", width, height, dpr });
      };
      if (!lastSent) {
        send();
        return;
      }
      if (
        Math.abs(lastSent.width - width) < 2 &&
        Math.abs(lastSent.height - height) < 2 &&
        Math.abs(lastSent.dpr - dpr) < 0.01
      ) {
        return;
      }
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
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
      if (background) backgroundRef.current = background;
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
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
    };
  }, [drawBitmap, stageRef]);

  const pushFrame = useCallback(
    (frame: PendingFrame) => {
      pendingFrameRef.current = frame;
      void pumpFrames();
    },
    [pumpFrames],
  );

  const clearFrame = useCallback(() => {
    decodeGenerationRef.current += 1;
    pendingFrameRef.current = null;
    closeBitmap(bitmapRef.current);
    bitmapRef.current = null;
    frameSizeRef.current = null;
    setFrameSize(null);
    setHasFrame(false);
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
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
    (clientX: number, clientY: number) => {
      const stage = stageRef.current;
      if (!stage) return null;
      const rect = stage.getBoundingClientRect();
      return mapClientPointToImage(clientX, clientY, rect, frameSizeRef.current);
    },
    [stageRef],
  );

  return { dims, frameSize, hasFrame, pushFrame, clearFrame, mapPointer };
}
