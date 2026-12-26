import { useEffect, useRef, useState } from "react";
import type { BrowserPanelEvent, BrowserStatus } from "@native-agent/protocol";
import { browserApi, onBrowserPanelEvent } from "./browserApi";
import { BrowserToolbar } from "./BrowserToolbar";
import { computeLetterbox } from "./frame";
import { useFrameRenderer } from "./useFrameRenderer";
import { useInputBridge } from "./useInputBridge";

type DisplayStatus = BrowserStatus | "waiting" | "closed";

interface UiState {
  url: string;
  title: string;
  status: DisplayStatus;
  error?: string;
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
  const [action, setAction] = useState<ActionState | null>(null);
  const [address, setAddress] = useState("");

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const hiddenInputRef = useRef<HTMLTextAreaElement | null>(null);
  const actionSeqRef = useRef(0);
  const actionTimerRef = useRef<number | undefined>(undefined);

  const { dims, frameSize, hasFrame, pushFrame, clearFrame, mapPointer } = useFrameRenderer(
    stageRef,
    canvasRef,
  );
  const { takeover, setTakeover, overlayProps, hiddenInputProps } = useInputBridge(
    mapPointer,
    overlayRef,
    hiddenInputRef,
  );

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
          if (document.activeElement !== addressInputRef.current) {
            setAddress(event.url === "about:blank" ? "" : event.url);
          }
          break;
        }
        case "frame": {
          pushFrame({
            image: event.image,
            width: event.width,
            height: event.height,
            seq: event.seq,
            mime: event.mime,
          });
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
          clearFrame();
          setInfo({ url: "", title: "", status: "closed", error: undefined });
          setAddress("");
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
  }, [pushFrame, clearFrame]);

  const marker =
    action &&
    action.x !== undefined &&
    action.y !== undefined &&
    frameSize &&
    dims.width > 0 &&
    dims.height > 0
      ? (() => {
          const box = computeLetterbox(dims.width, dims.height, frameSize);
          return box
            ? { left: box.offsetX + action.x * box.scale, top: box.offsetY + action.y * box.scale }
            : null;
        })()
      : null;

  const hint = emptyHint(info, hasFrame);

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
        {takeover && <span className="browser-badge status-takeover">手动接管</span>}
        <span className={`browser-badge status-${info.status}`}>{STATUS_LABEL[info.status]}</span>
      </div>
      <BrowserToolbar
        address={address}
        addressInputRef={addressInputRef}
        onAddressChange={setAddress}
        takeover={takeover}
        onToggleTakeover={() => setTakeover((value) => !value)}
      />
      <div className="browser-stage" ref={stageRef}>
        <canvas className="browser-canvas" ref={canvasRef} />
        {hint && <div className="browser-empty">{hint}</div>}
        {info.status === "error" && info.error && hasFrame && (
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
            <span
              className={`browser-status-dot status-${action.status === "error" ? "error" : "running"}`}
            />
            <span className="browser-action-label">{action.label}</span>
          </div>
        )}
        <div
          ref={overlayRef}
          className={`browser-interaction-layer${takeover ? " active" : ""}`}
          {...overlayProps}
        />
        <textarea
          ref={hiddenInputRef}
          className="browser-takeover-input"
          aria-hidden="true"
          tabIndex={-1}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          {...hiddenInputProps}
        />
      </div>
    </div>
  );
}
