import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserPanelEvent, BrowserStatus } from "../../../extension/src/browser/protocol";
import { browserApi, onBrowserPanelEvent } from "./browserApi";

type DisplayStatus = BrowserStatus | "waiting" | "closed";

interface UiState {
  url: string;
  title: string;
  status: DisplayStatus;
  error?: string;
}

interface FrameState {
  image: string;
  width: number;
  height: number;
}

type ActionEvent = Extract<BrowserPanelEvent, { type: "action" }>;

interface ActionState extends ActionEvent {
  id: number;
}

const STATUS_LABEL: Record<DisplayStatus, string> = {
  waiting: "等待操作",
  running: "运行中",
  idle: "已休眠",
  error: "错误",
  closed: "已关闭",
};

function emptyHint(state: UiState, hasFrame: boolean): string {
  if (state.status === "waiting") {
    return "等待浏览器操作";
  }
  if (state.status === "closed") {
    return "浏览器已关闭";
  }
  if (state.status === "error") {
    return state.error || "浏览器出错";
  }
  if (state.status === "idle" && !hasFrame) {
    return "浏览器已休眠，下次操作会自动重启";
  }
  if (!hasFrame) {
    return "正在加载页面…";
  }
  return "";
}

export function BrowserView() {
  const [info, setInfo] = useState<UiState>({ url: "", title: "", status: "waiting" });
  const [frame, setFrame] = useState<FrameState | null>(null);
  const [action, setAction] = useState<ActionState | null>(null);
  const [dims, setDims] = useState({ width: 0, height: 0 });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const actionSeqRef = useRef(0);
  const actionTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const dispose = onBrowserPanelEvent((event) => {
      if (!event || typeof event !== "object") {
        return;
      }
      switch (event.type) {
        case "state": {
          setInfo({
            url: event.url,
            title: event.title,
            status: event.status,
            ...(event.error ? { error: event.error } : {}),
          });
          break;
        }
        case "frame": {
          setFrame({ image: event.image, width: event.width, height: event.height });
          browserApi.postMessage({ type: "frame_ack", seq: event.seq });
          break;
        }
        case "action": {
          actionSeqRef.current += 1;
          setAction({ ...event, id: actionSeqRef.current });
          if (actionTimerRef.current !== undefined) {
            window.clearTimeout(actionTimerRef.current);
          }
          if (event.status !== "start") {
            actionTimerRef.current = window.setTimeout(
              () => setAction(null),
              event.x !== undefined && event.y !== undefined ? 1800 : 2800,
            );
          }
          break;
        }
        case "closed": {
          setInfo({ url: "", title: "", status: "closed" });
          setFrame(null);
          setAction(null);
          break;
        }
        default:
          break;
      }
    });
    browserApi.postMessage({ type: "ready" });
    return () => {
      dispose();
      if (actionTimerRef.current !== undefined) {
        window.clearTimeout(actionTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const update = () => {
      const rect = stage.getBoundingClientRect();
      setDims({
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!canvas || !image || dims.width <= 0 || dims.height <= 0) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const cw = dims.width;
    const ch = dims.height;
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
    const scale = Math.min(cw / image.naturalWidth, ch / image.naturalHeight);
    const drawWidth = image.naturalWidth * scale;
    const drawHeight = image.naturalHeight * scale;
    ctx.drawImage(image, (cw - drawWidth) / 2, (ch - drawHeight) / 2, drawWidth, drawHeight);
  }, [dims]);

  useEffect(() => {
    draw();
  }, [draw]);

  useEffect(() => {
    if (!frame) {
      imageRef.current = null;
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
        }
      }
      return;
    }
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      if (cancelled) {
        return;
      }
      imageRef.current = image;
      draw();
    };
    image.src = frame.image;
    return () => {
      cancelled = true;
    };
  }, [frame, draw]);

  const marker =
    action &&
    action.x !== undefined &&
    action.y !== undefined &&
    frame &&
    dims.width > 0 &&
    dims.height > 0
      ? (() => {
          const scale = Math.min(dims.width / frame.width, dims.height / frame.height);
          const drawWidth = frame.width * scale;
          const drawHeight = frame.height * scale;
          return {
            left: (dims.width - drawWidth) / 2 + action.x * scale,
            top: (dims.height - drawHeight) / 2 + action.y * scale,
          };
        })()
      : null;

  const hint = emptyHint(info, Boolean(frame));

  return (
    <div className="browser-view">
      <div className="browser-header">
        <span className={`browser-status-dot status-${info.status}`} />
        <div className="browser-meta">
          <div className="browser-title">{info.title || "浏览器"}</div>
          <div className="browser-url" title={info.url}>
            {info.url || "尚未打开页面"}
          </div>
        </div>
        <span className={`browser-badge status-${info.status}`}>
          {STATUS_LABEL[info.status]}
        </span>
      </div>
      <div className="browser-stage" ref={stageRef}>
        <canvas className="browser-canvas" ref={canvasRef} />
        {hint && <div className="browser-empty">{hint}</div>}
        {info.status === "error" && info.error && frame && (
          <div className="browser-error-banner">{info.error}</div>
        )}
        {marker && action && (
          <div
            key={action.id}
            className={`browser-action-marker status-${action.status}`}
            style={{ left: marker.left, top: marker.top }}
          />
        )}
        {action && (
          <div className={`browser-action-toast status-${action.status}`}>
            <span className={`browser-status-dot status-${action.status === "error" ? "error" : "running"}`} />
            <span className="browser-action-label">{action.label}</span>
          </div>
        )}
      </div>
    </div>
  );
}
