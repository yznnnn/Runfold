import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Hand, RotateCw } from "lucide-react";
import type {
  BrowserModifierKey,
  BrowserMouseButton,
  BrowserPanelEvent,
  BrowserStatus,
} from "../../../extension/src/browser/protocol";
import { browserApi, onBrowserPanelEvent } from "./browserApi";

type DisplayStatus = BrowserStatus | "waiting" | "closed";

interface UiState {
  url: string;
  title: string;
  status: DisplayStatus;
  error?: string;
}

interface FrameSize {
  width: number;
  height: number;
}

interface PendingFrame {
  image: string;
  width: number;
  height: number;
  seq: number;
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

const MIN_CONTAINER_SIDE = 40;
const RESIZE_DEBOUNCE_MS = 150;
const MOUSE_MOVE_THROTTLE_MS = 16;

function closeBitmap(source: CanvasImageSource | null): void {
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

async function decodeBase64Jpeg(base64: string): Promise<CanvasImageSource> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: "image/jpeg" });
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

function pointerButton(button: number): BrowserMouseButton {
  if (button === 1) {
    return "middle";
  }
  if (button === 2) {
    return "right";
  }
  return "left";
}

export function BrowserView() {
  const [info, setInfo] = useState<UiState>({ url: "", title: "", status: "waiting" });
  const [action, setAction] = useState<ActionState | null>(null);
  const [dims, setDims] = useState({ width: 0, height: 0 });
  const [frameSize, setFrameSize] = useState<FrameSize | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [address, setAddress] = useState("");
  const [takeover, setTakeover] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const hiddenInputRef = useRef<HTMLTextAreaElement | null>(null);
  const bitmapRef = useRef<CanvasImageSource | null>(null);
  const pendingFrameRef = useRef<PendingFrame | null>(null);
  const decodingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const dimsRef = useRef({ width: 0, height: 0 });
  const frameSizeRef = useRef<FrameSize | null>(null);
  const decodeGenerationRef = useRef(0);
  const actionSeqRef = useRef(0);
  const actionTimerRef = useRef<number | undefined>(undefined);
  const schedulePumpRef = useRef<() => void>(() => undefined);
  const composingRef = useRef(false);
  const pointerDownRef = useRef(false);
  const lastMoveAtRef = useRef(0);
  const clickStateRef = useRef({ time: 0, x: 0, y: 0, count: 0 });

  const drawBitmap = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const { width: cw, height: ch } = dimsRef.current;
    if (cw <= 0 || ch <= 0) {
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
    const logical = frameSizeRef.current;
    const logicalWidth = logical && logical.width > 0 ? logical.width : cw;
    const logicalHeight = logical && logical.height > 0 ? logical.height : ch;
    const scale = Math.min(cw / logicalWidth, ch / logicalHeight);
    const drawWidth = logicalWidth * scale;
    const drawHeight = logicalHeight * scale;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(
      source,
      (cw - drawWidth) / 2,
      (ch - drawHeight) / 2,
      drawWidth,
      drawHeight,
    );
  }, []);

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
          // latest-wins：只保留最新待解码帧
          pendingFrameRef.current = {
            image: event.image,
            width: event.width,
            height: event.height,
            seq: event.seq,
          };
          schedulePumpRef.current();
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
          decodeGenerationRef.current += 1;
          pendingFrameRef.current = null;
          decodingRef.current = false;
          const old = bitmapRef.current;
          bitmapRef.current = null;
          closeBitmap(old);
          frameSizeRef.current = null;
          setFrameSize(null);
          setHasFrame(false);
          setInfo({ url: "", title: "", status: "closed", error: undefined });
          setAddress("");
          setAction(null);
          const canvas = canvasRef.current;
          if (canvas) {
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.clearRect(0, 0, canvas.width, canvas.height);
            }
          }
          break;
        }
        default:
          break;
      }
    });
    browserApi.postMessage({ type: "ready" });
    return () => {
      dispose();
      decodeGenerationRef.current += 1;
      if (actionTimerRef.current !== undefined) {
        window.clearTimeout(actionTimerRef.current);
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
      closeBitmap(bitmapRef.current);
      bitmapRef.current = null;
    };
  }, []);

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
  }, [drawBitmap]);

  useEffect(() => {
    const input = hiddenInputRef.current;
    if (!input) {
      return;
    }
    if (takeover) {
      input.value = "";
      input.focus();
    } else {
      input.blur();
      input.value = "";
      composingRef.current = false;
      pointerDownRef.current = false;
    }
  }, [takeover]);

  const mapPointer = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const stage = stageRef.current;
      if (!stage) {
        return null;
      }
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      const logical = frameSizeRef.current;
      const logicalWidth = logical && logical.width > 0 ? logical.width : rect.width;
      const logicalHeight = logical && logical.height > 0 ? logical.height : rect.height;
      const scale = Math.min(rect.width / logicalWidth, rect.height / logicalHeight);
      if (scale <= 0) {
        return null;
      }
      const drawWidth = logicalWidth * scale;
      const drawHeight = logicalHeight * scale;
      const offsetX = (rect.width - drawWidth) / 2;
      const offsetY = (rect.height - drawHeight) / 2;
      const x = (clientX - rect.left - offsetX) / scale;
      const y = (clientY - rect.top - offsetY) / scale;
      return {
        x: Math.max(0, Math.min(logicalWidth, x)),
        y: Math.max(0, Math.min(logicalHeight, y)),
      };
    },
    [],
  );

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) {
      return;
    }
    const onWheel = (event: WheelEvent) => {
      if (!takeover) {
        return;
      }
      event.preventDefault();
      const mapped = mapPointer(event.clientX, event.clientY);
      if (!mapped) {
        return;
      }
      browserApi.postMessage({
        type: "wheel",
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        x: mapped.x,
        y: mapped.y,
      });
    };
    overlay.addEventListener("wheel", onWheel, { passive: false });
    return () => overlay.removeEventListener("wheel", onWheel);
  }, [takeover, mapPointer]);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!takeover) {
      return;
    }
    event.preventDefault();
    hiddenInputRef.current?.focus();
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) {
      return;
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获失败不影响后续事件
    }
    pointerDownRef.current = true;
    const button = pointerButton(event.button);
    const now = performance.now();
    const previous = clickStateRef.current;
    const clickCount =
      button === "left" &&
      now - previous.time < 400 &&
      Math.hypot(mapped.x - previous.x, mapped.y - previous.y) < 6
        ? Math.min(3, previous.count + 1)
        : 1;
    clickStateRef.current = { time: now, x: mapped.x, y: mapped.y, count: clickCount };
    browserApi.postMessage({
      type: "mouse",
      action: "move",
      x: mapped.x,
      y: mapped.y,
      button,
      clickCount,
    });
    browserApi.postMessage({
      type: "mouse",
      action: "down",
      x: mapped.x,
      y: mapped.y,
      button,
      clickCount,
    });
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!takeover) {
      return;
    }
    const now = performance.now();
    if (!pointerDownRef.current && now - lastMoveAtRef.current < MOUSE_MOVE_THROTTLE_MS) {
      return;
    }
    lastMoveAtRef.current = now;
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) {
      return;
    }
    browserApi.postMessage({
      type: "mouse",
      action: "move",
      x: mapped.x,
      y: mapped.y,
      button: pointerButton(event.button),
      clickCount: 1,
    });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!takeover) {
      return;
    }
    event.preventDefault();
    pointerDownRef.current = false;
    const mapped = mapPointer(event.clientX, event.clientY);
    if (!mapped) {
      return;
    }
    browserApi.postMessage({
      type: "mouse",
      action: "up",
      x: mapped.x,
      y: mapped.y,
      button: pointerButton(event.button),
      clickCount: Math.max(1, clickStateRef.current.count),
    });
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略释放指针捕获失败
    }
  };

  const handleHiddenKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!takeover) {
      return;
    }
    const native = event.nativeEvent;
    if (native.isComposing || composingRef.current || event.key === "Process" || native.keyCode === 229) {
      return;
    }
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
      return;
    }
    const modifiers: BrowserModifierKey[] = [];
    if (event.altKey) modifiers.push("Alt");
    if (event.ctrlKey) modifiers.push("Control");
    if (event.metaKey) modifiers.push("Meta");
    if (event.shiftKey) modifiers.push("Shift");
    const printable = event.key.length === 1;
    const onlyShift = modifiers.every((modifier) => modifier === "Shift");
    if (printable && onlyShift) {
      // 普通字符交给隐藏 textarea 的 input 事件统一转发文本
      return;
    }
    event.preventDefault();
    browserApi.postMessage({ type: "key", key: event.key, modifiers });
  };

  const handleHiddenInput = (event: React.FormEvent<HTMLTextAreaElement>) => {
    if (!takeover || composingRef.current) {
      return;
    }
    if ((event.nativeEvent as InputEvent).isComposing) {
      return;
    }
    const target = event.currentTarget;
    const text = target.value;
    target.value = "";
    if (text) {
      browserApi.postMessage({ type: "text", text });
    }
  };

  const handleCompositionEnd = (event: React.CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    const target = event.currentTarget;
    const text = target.value;
    target.value = "";
    if (takeover && text) {
      browserApi.postMessage({ type: "text", text });
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!takeover) {
      return;
    }
    event.preventDefault();
    const text = event.clipboardData.getData("text");
    if (text) {
      browserApi.postMessage({ type: "text", text });
    }
  };

  const marker =
    action &&
    action.x !== undefined &&
    action.y !== undefined &&
    frameSize &&
    dims.width > 0 &&
    dims.height > 0
      ? (() => {
          const scale = Math.min(dims.width / frameSize.width, dims.height / frameSize.height);
          const drawWidth = frameSize.width * scale;
          const drawHeight = frameSize.height * scale;
          return {
            left: (dims.width - drawWidth) / 2 + action.x * scale,
            top: (dims.height - drawHeight) / 2 + action.y * scale,
          };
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
      <div className="browser-toolbar">
        <button
          type="button"
          className="browser-nav-btn"
          title="后退"
          aria-label="后退"
          onClick={() => browserApi.postMessage({ type: "back" })}
        >
          <ArrowLeft size={14} />
        </button>
        <button
          type="button"
          className="browser-nav-btn"
          title="前进"
          aria-label="前进"
          onClick={() => browserApi.postMessage({ type: "forward" })}
        >
          <ArrowRight size={14} />
        </button>
        <button
          type="button"
          className="browser-nav-btn"
          title="刷新"
          aria-label="刷新页面"
          onClick={() => browserApi.postMessage({ type: "reload" })}
        >
          <RotateCw size={14} />
        </button>
        <form
          className="browser-address-form"
          onSubmit={(event) => {
            event.preventDefault();
            const target = address.trim();
            if (!target) {
              return;
            }
            browserApi.postMessage({ type: "navigate", url: target });
            addressInputRef.current?.blur();
          }}
        >
          <input
            ref={addressInputRef}
            className="browser-address"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            placeholder="输入网址后回车，如 example.com"
            spellCheck={false}
            aria-label="地址栏"
          />
        </form>
        <button
          type="button"
          className={`browser-takeover-btn${takeover ? " active" : ""}`}
          title={takeover ? "交还控制权" : "人工接管鼠标和键盘"}
          aria-label={takeover ? "交还控制权" : "人工接管"}
          onClick={() => setTakeover((value) => !value)}
        >
          <Hand size={13} />
          <span>{takeover ? "交还" : "接管"}</span>
        </button>
      </div>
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
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onContextMenu={(event) => {
            if (takeover) {
              event.preventDefault();
            }
          }}
        />
        <textarea
          ref={hiddenInputRef}
          className="browser-takeover-input"
          aria-hidden="true"
          tabIndex={-1}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={handleHiddenKeyDown}
          onInput={handleHiddenInput}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
        />
      </div>
    </div>
  );
}
