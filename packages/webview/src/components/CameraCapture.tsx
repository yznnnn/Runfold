import { useEffect, useRef, useState } from "react";

const CAMERA_START_TIMEOUT_MS = 15000;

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

export function CameraCapture({
  onCapture,
  onClose,
}: {
  onCapture: (file: File) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [status, setStatus] = useState<"starting" | "ready" | "error">("starting");
  const [framesReady, setFramesReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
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
  }, []);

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
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={() => setFramesReady(true)}
          />
          {status === "starting" && <div className="camera-placeholder">正在打开摄像头…</div>}
          {status === "error" && (
            <div className="camera-placeholder camera-placeholder-error">{error}</div>
          )}
        </div>
        <div className="camera-actions">
          <button
            className="btn primary"
            onClick={capture}
            disabled={status !== "ready" || !framesReady}
          >
            截图
          </button>
          <button className="btn secondary" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
