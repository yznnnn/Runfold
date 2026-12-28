import { useEffect, useRef, useState } from "react";
import type { ExtensionToWebviewMessage, MediaCaptureMode } from "@runfold/protocol";
import { vscode } from "../vscodeApi";

const CAMERA_START_TIMEOUT_MS = 15000;
const CAMERA_BRIDGE_TIMEOUT_MS = 25000;
const PHOTO_TIMEOUT_MS = 15000;

function describeCameraError(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "摄像头权限被拒绝，请在浏览器地址栏的站点设置中允许访问摄像头后重试";
      case "NotFoundError":
      case "OverconstrainedError":
        return "未检测到可用的摄像头";
      case "NotReadableError":
        return "摄像头被其他程序占用或无法启动";
    }
  }
  return error instanceof Error ? `打开摄像头失败：${error.message}` : "打开摄像头失败";
}

function createRequestId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `camera-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function dataUrlToFile(dataUrl: string, fileName: string): File {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) {
    throw new Error("摄像头照片数据无效");
  }
  const mimeType = match[1] || "image/jpeg";
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";
  let bytes: Uint8Array;
  if (isBase64) {
    const binary = atob(payload);
    bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(payload));
  }
  return new File([bytes as unknown as BlobPart], fileName, { type: mimeType });
}

export function CameraCapture({
  mediaCapture = "webview",
  onCapture,
  onClose,
}: {
  mediaCapture?: MediaCaptureMode;
  onCapture: (file: File) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const bridge = mediaCapture === "extension";
  const [status, setStatus] = useState<"starting" | "ready" | "error">("starting");
  const [framesReady, setFramesReady] = useState(false);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const pendingPhotoRef = useRef<{
    requestId: string;
    resolve: (result: { dataUrl?: string; error?: string }) => void;
    timer: number;
  } | null>(null);

  useEffect(() => {
    if (bridge) {
      return;
    }
    let cancelled = false;
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      if (!cancelled) {
        setStatus("error");
        setError(
          "等待摄像头授权超时。当前浏览器环境可能不支持摄像头（如 IDE 内置浏览器），请改用 Edge 或 Chrome 等浏览器打开，或检查站点摄像头权限后重试。",
        );
      }
    }, CAMERA_START_TIMEOUT_MS);
    const stopStream = () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        window.clearTimeout(timer);
        setStatus("error");
        setError("当前环境不支持摄像头访问（需要 HTTPS 或 localhost 访问）");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
          audio: false,
        });
        window.clearTimeout(timer);
        if (cancelled || timedOut) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          void video.play().catch(() => undefined);
        }
        setStatus("ready");
      } catch (err) {
        window.clearTimeout(timer);
        if (!cancelled && !timedOut) {
          setStatus("error");
          setError(describeCameraError(err));
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      stopStream();
    };
  }, [bridge]);

  // 桌面端 VS Code：摄像头由扩展宿主无头浏览器采集，这里只接收预览帧与拍照结果
  useEffect(() => {
    if (!bridge) {
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!cancelled) {
        setStatus("error");
        setError("等待摄像头就绪超时，请检查摄像头设备与系统权限后重试");
      }
    }, CAMERA_BRIDGE_TIMEOUT_MS);
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      if (message.type === "camera_capture_ready") {
        window.clearTimeout(timer);
        return;
      }
      if (message.type === "camera_capture_frame") {
        window.clearTimeout(timer);
        setFrameUrl(message.dataUrl);
        setFramesReady(true);
        setStatus((current) => (current === "error" ? current : "ready"));
        return;
      }
      if (message.type === "camera_capture_failed") {
        window.clearTimeout(timer);
        setStatus("error");
        setError(message.error);
        return;
      }
      if (message.type === "camera_capture_photo_result") {
        const pending = pendingPhotoRef.current;
        if (!pending || pending.requestId !== message.requestId) {
          return;
        }
        pendingPhotoRef.current = null;
        window.clearTimeout(pending.timer);
        pending.resolve({
          ...(typeof message.dataUrl === "string" ? { dataUrl: message.dataUrl } : {}),
          ...(typeof message.error === "string" ? { error: message.error } : {}),
        });
      }
    };
    window.addEventListener("message", handler);
    vscode.postMessage({ type: "camera_capture_start" });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", handler);
      const pending = pendingPhotoRef.current;
      if (pending) {
        pendingPhotoRef.current = null;
        window.clearTimeout(pending.timer);
      }
      vscode.postMessage({ type: "camera_capture_close" });
    };
  }, [bridge]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const capture = () => {
    if (bridge) {
      if (status !== "ready" || !framesReady || capturing) {
        return;
      }
      const requestId = createRequestId();
      setCapturing(true);
      const resultPromise = new Promise<{ dataUrl?: string; error?: string }>((resolve) => {
        const timer = window.setTimeout(() => {
          if (pendingPhotoRef.current?.requestId === requestId) {
            pendingPhotoRef.current = null;
          }
          resolve({ error: "拍照超时，请重试" });
        }, PHOTO_TIMEOUT_MS);
        pendingPhotoRef.current = { requestId, resolve, timer };
      });
      vscode.postMessage({ type: "camera_capture_photo", requestId });
      void resultPromise.then((result) => {
        setCapturing(false);
        if (result.error || !result.dataUrl) {
          setStatus("error");
          setError(result.error ?? "拍照失败，请重试");
          return;
        }
        try {
          onCapture(dataUrlToFile(result.dataUrl, `camera-${Date.now()}.jpg`));
        } catch (err) {
          setStatus("error");
          setError(err instanceof Error ? err.message : "拍照失败，请重试");
        }
      });
      return;
    }
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      setStatus("error");
      setError("截图失败，请重试");
      return;
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setStatus("error");
          setError("截图失败，请重试");
          return;
        }
        onCapture(new File([blob], `camera-${Date.now()}.jpg`, { type: "image/jpeg" }));
      },
      "image/jpeg",
      0.92,
    );
  };

  return (
    <div className="camera-overlay" role="dialog" aria-modal="true" aria-label="摄像头拍照">
      <div className="camera-modal">
        <div className="camera-title">摄像头拍照</div>
        <div className="camera-preview">
          {bridge ? (
            frameUrl ? (
              <img src={frameUrl} alt="摄像头预览" />
            ) : null
          ) : (
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              onLoadedMetadata={() => setFramesReady(true)}
            />
          )}
          {status === "starting" && <div className="camera-placeholder">正在打开摄像头…</div>}
          {status === "error" && (
            <div className="camera-placeholder camera-placeholder-error">{error}</div>
          )}
        </div>
        <div className="camera-actions">
          <button
            className="btn primary"
            onClick={capture}
            disabled={status !== "ready" || !framesReady || capturing}
          >
            {capturing ? "拍照中…" : "截图"}
          </button>
          <button className="btn secondary" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
