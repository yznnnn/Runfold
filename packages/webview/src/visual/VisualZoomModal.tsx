import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { readVisualPalette } from "./theme";
import type { MountResult, VisualRenderer, VisualTheme } from "./types";

/** 图形全屏放大弹窗：沙箱类图形以更大尺寸重挂交互实例，纯图形引擎展示静态矢量快照 */
export function VisualZoomModal({
  label,
  snapshotHtml,
  renderer,
  code,
  theme,
  onClose,
}: {
  label: string;
  snapshotHtml: string;
  renderer?: VisualRenderer;
  code?: string;
  theme: VisualTheme;
  onClose: () => void;
}) {
  const interactive = Boolean(renderer?.supportsInteractiveZoom && code);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(interactive);
  const [error, setError] = useState<string | null>(null);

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

  useEffect(() => {
    if (!interactive || !renderer || !code) {
      return;
    }
    const mountElement = mountRef.current;
    if (!mountElement) {
      return;
    }
    const controller = new AbortController();
    let result: MountResult | null = null;
    setLoading(true);
    setError(null);
    void renderer
      .mount(mountElement, code, {
        theme,
        signal: controller.signal,
        palette: readVisualPalette(theme),
      })
      .then((mounted) => {
        if (controller.signal.aborted) {
          mounted.cleanup();
          return;
        }
        result = mounted;
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (reason instanceof DOMException && reason.name === "AbortError") {
          return;
        }
        const message =
          reason instanceof Error && reason.message
            ? reason.message
            : String(reason || "图形加载失败");
        setLoading(false);
        setError(message);
      });
    return () => {
      controller.abort();
      result?.cleanup();
      result = null;
      mountElement.replaceChildren();
    };
  }, [interactive, renderer, code, theme]);

  return createPortal(
    <div
      className="visual-zoom-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${label} 图形放大查看`}
      onClick={onClose}
    >
      <div className="visual-zoom-dialog" onClick={(event) => event.stopPropagation()}>
        <div className="visual-zoom-header">
          <span className="visual-zoom-title">{label}</span>
          <button
            type="button"
            className="visual-zoom-close"
            title="关闭"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div className={interactive ? "visual-zoom-body is-interactive" : "visual-zoom-body"}>
          {interactive ? (
            <>
              {error && (
                <div className="visual-zoom-error" role="alert">
                  {error}
                </div>
              )}
              <div
                ref={mountRef}
                className="visual-zoom-mount"
                style={{ display: error ? "none" : undefined }}
              />
              {loading && !error && <div className="visual-zoom-loading">图形加载中…</div>}
              {error && (
                <div
                  className="visual-zoom-fallback"
                  dangerouslySetInnerHTML={{ __html: snapshotHtml }}
                />
              )}
            </>
          ) : (
            <div className="visual-zoom-static" dangerouslySetInnerHTML={{ __html: snapshotHtml }} />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
