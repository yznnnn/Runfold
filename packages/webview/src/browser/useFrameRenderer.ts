import { useEffect, useMemo, useState, type RefObject } from "react";
import { browserApi } from "./browserApi";
import { FrameCanvasRenderer } from "../shared/frame-canvas";
import type { FrameSize, PendingFrame } from "./frame";

export interface FrameRenderer {
  dims: FrameSize;
  frameSize: FrameSize | null;
  hasFrame: boolean;
  pushFrame(frame: PendingFrame): void;
  clearFrame(): void;
  mapPointer(clientX: number, clientY: number): { x: number; y: number } | null;
}

/** 浏览器画面渲染薄壳：状态同步到 React，绘制与尺寸/坐标逻辑复用 FrameCanvasRenderer */
export function useFrameRenderer(
  stageRef: RefObject<HTMLDivElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
): FrameRenderer {
  const [dims, setDims] = useState<FrameSize>({ width: 0, height: 0 });
  const [frameState, setFrameState] = useState<{ frameSize: FrameSize | null; hasFrame: boolean }>({
    frameSize: null,
    hasFrame: false,
  });
  const renderer = useMemo(
    () =>
      new FrameCanvasRenderer({
        canvas: () => canvasRef.current,
        backgroundVariables: ["--rf-bg", "--vscode-editor-background"],
        onViewportChange: ({ width, height }) => {
          setDims((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
        },
        onResize: ({ width, height, dpr }) => {
          browserApi.postMessage({ type: "resize", width, height, dpr });
        },
        onFrameStateChange: (next) => {
          setFrameState((prev) =>
            prev.hasFrame === next.hasFrame &&
            prev.frameSize?.width === next.frameSize?.width &&
            prev.frameSize?.height === next.frameSize?.height
              ? prev
              : next,
          );
        },
      }),
    [canvasRef],
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const detach = renderer.attach(stage);
    return () => {
      detach();
      renderer.dispose();
    };
  }, [renderer, stageRef]);

  const mapPointer = useMemo(
    () => (clientX: number, clientY: number) => renderer.mapPointer(clientX, clientY),
    [renderer],
  );

  return {
    dims,
    frameSize: frameState.frameSize,
    hasFrame: frameState.hasFrame,
    pushFrame: (frame) => renderer.pushFrame(frame),
    clearFrame: () => renderer.clearFrame(),
    mapPointer,
  };
}
