import { useEffect, useMemo, useState, type RefObject } from "react";
import { computerApi } from "./computerApi";
import { FrameCanvasRenderer } from "../shared/frame-canvas";
import type { FrameSize, PendingFrame } from "../browser/frame";
import type { Size } from "./geometry";

export interface ComputerFrameRenderer {
  dims: Size;
  frameSize: Size | null;
  hasFrame: boolean;
  pushFrame(frame: PendingFrame): void;
  clearFrame(): void;
  mapPointer(clientX: number, clientY: number): { x: number; y: number } | null;
}

/** 电脑投影帧渲染薄壳：绘制、解码与尺寸逻辑复用 FrameCanvasRenderer */
export function useComputerFrameRenderer(
  stageRef: RefObject<HTMLDivElement | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
): ComputerFrameRenderer {
  const [dims, setDims] = useState<Size>({ width: 0, height: 0 });
  const [frameState, setFrameState] = useState<{ frameSize: Size | null; hasFrame: boolean }>({
    frameSize: null,
    hasFrame: false,
  });

  const renderer = useMemo(
    () =>
      new FrameCanvasRenderer({
        canvas: () => canvasRef.current,
        requireFrameForPointer: true,
        pixelSharpness: true,
        backgroundVariables: ["--rf-bg", "--vscode-editor-background"],
        onViewportChange: ({ width, height }) => {
          setDims((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
        },
        onResize: ({ width, height, dpr }) => {
          computerApi.postMessage({ type: "resize", width, height, dpr });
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
