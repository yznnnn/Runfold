import { useEffect, useRef, useState } from "react";
import { Hand, Square } from "lucide-react";
import type { ComputerPanelEvent, ComputerPanelStatus } from "@runfold/protocol";
import { computerApi, onComputerPanelEvent } from "./computerApi";
import { computeComputerLetterbox } from "./geometry";
import { useComputerFrameRenderer } from "./useComputerFrameRenderer";
import { useComputerInputBridge } from "./useComputerInputBridge";

type StateEvent = Extract<ComputerPanelEvent, { type: "state" }>;
type ActionEvent = Extract<ComputerPanelEvent, { type: "action" }>;

interface ActionState extends ActionEvent {
  id: number;
}

const DOT_CLASS: Record<ComputerPanelStatus, string> = {
  idle: "paused",
  streaming: "live",
  paused: "paused",
  takeover: "takeover",
  unavailable: "warn",
  error: "error",
};

function statusText(state: StateEvent): string {
  if (state.takeover || state.status === "takeover") return "手动接管中";
  switch (state.status) {
    case "streaming":
      if (state.message === "AI 正在操作") return "AI 正在操作";
      if (state.message?.startsWith("正在连接")) return state.message;
      return "实时画面";
    case "paused":
      return "已暂停";
    case "unavailable":
      return state.message || "桌面不可用";
    case "error":
      return state.error || state.message || "画面错误";
    default:
      return "未连接";
  }
}

export function ComputerView() {
  const [state, setState] = useState<StateEvent>({ type: "state", status: "idle", takeover: false });
  const [action, setAction] = useState<ActionState | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const hiddenInputRef = useRef<HTMLTextAreaElement | null>(null);
  const actionSeqRef = useRef(0);
  const actionTimerRef = useRef<number | undefined>(undefined);

  const { dims, frameSize, hasFrame, pushFrame, clearFrame, mapPointer } =
    useComputerFrameRenderer(stageRef, canvasRef);
  const { overlayProps, hiddenInputProps } = useComputerInputBridge(
    state.takeover,
    mapPointer,
    overlayRef,
    hiddenInputRef,
  );

  useEffect(() => {
    const dispose = onComputerPanelEvent((event) => {
      if (!event || typeof event !== "object") return;
      switch (event.type) {
        case "state":
          setState(event);
          break;
        case "frame":
          pushFrame({
            image: event.image,
            width: event.width,
            height: event.height,
            seq: event.seq,
            mime: event.mime,
          });
          break;
        case "action": {
          actionSeqRef.current += 1;
          setAction({ ...event, id: actionSeqRef.current });
          if (actionTimerRef.current !== undefined) window.clearTimeout(actionTimerRef.current);
          if (event.status !== "start") {
            actionTimerRef.current = window.setTimeout(
              () => setAction(null),
              event.x !== undefined && event.y !== undefined ? 2000 : 3000,
            );
          }
          break;
        }
        case "closed":
          clearFrame();
          setState({ type: "state", status: "idle", takeover: false });
          setAction(null);
          break;
        default:
          break;
      }
    });
    computerApi.postMessage({ type: "ready" });
    return () => {
      dispose();
      if (actionTimerRef.current !== undefined) window.clearTimeout(actionTimerRef.current);
    };
  }, [pushFrame, clearFrame]);

  const marker =
    action && action.x !== undefined && action.y !== undefined && frameSize && dims.width > 0
      ? (() => {
          const box = computeComputerLetterbox(dims.width, dims.height, frameSize);
          return box
            ? { left: box.offsetX + action.x! * box.scale, top: box.offsetY + action.y! * box.scale }
            : null;
        })()
      : null;

  const emptyHint = (() => {
    if (state.status === "error") return state.error || state.message || "桌面画面不可用";
    if (state.status === "unavailable") return state.message || "电脑控制未启用或桌面不可用";
    if (state.status === "paused" && !hasFrame) return "画面已暂停（切回本标签页后自动恢复）";
    if (!hasFrame && state.status !== "idle") return "正在获取桌面画面…";
    if (state.status === "idle" && !hasFrame) return "正在连接桌面画面…";
    return "";
  })();

  return (
    <div className="computer-view">
      <div className="computer-toolbar">
        <div className="computer-status-group">
          <span className={`computer-status-dot ${DOT_CLASS[state.status]}`} />
          <span className="computer-status-text">{statusText(state)}</span>
          {state.screenWidth && state.screenHeight && (
            <span className="computer-dims">
              {state.screenWidth}×{state.screenHeight}
            </span>
          )}
        </div>
        <div className="computer-toolbar-actions">
          {state.takeover ? (
            <button
              type="button"
              className="computer-btn primary"
              title="交还桌面控制权给 AI"
              onClick={() => computerApi.postMessage({ type: "takeover", enabled: false })}
            >
              <Hand size={13} />
              <span>交还 AI</span>
            </button>
          ) : (
            <button
              type="button"
              className="computer-btn"
              title="暂停 AI 并手动接管鼠标键盘"
              onClick={() => computerApi.postMessage({ type: "takeover", enabled: true })}
            >
              <Hand size={13} />
              <span>接管 / 暂停 AI</span>
            </button>
          )}
          <button
            type="button"
            className="computer-btn danger"
            title="中止在途动作并撤销所有会话的电脑控制授权"
            onClick={() => computerApi.postMessage({ type: "stop" })}
          >
            <Square size={11} />
            <span>停止电脑控制</span>
          </button>
        </div>
      </div>
      <div className="computer-stage" ref={stageRef}>
        <canvas className="computer-canvas" ref={canvasRef} />
        {emptyHint && <div className="computer-empty">{emptyHint}</div>}
        {state.message && state.status === "streaming" && state.message !== "实时画面" && (
          <div className="computer-substatus">{state.message}</div>
        )}
        {state.error && state.status === "takeover" && (
          <div className="computer-error-banner">{state.error}</div>
        )}
        {state.takeover && (
          <div className="computer-takeover-banner">
            手动接管中：可直接在画面上点击、拖拽、滚轮与输入（支持中文输入法）；AI 动作已暂停。
          </div>
        )}
        {marker && action && (
          <div
            key={action.id}
            className={`computer-action-marker status-${action.status}`}
            style={{ left: marker.left, top: marker.top }}
          />
        )}
        {action && !state.takeover && (
          <div className={`computer-action-toast status-${action.status}`}>
            <span>{action.label}</span>
          </div>
        )}
        <div
          ref={overlayRef}
          className={`computer-interaction-layer${state.takeover ? " active" : ""}`}
          {...overlayProps}
        />
        <textarea
          ref={hiddenInputRef}
          className="computer-takeover-input"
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
