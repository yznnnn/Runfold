import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Code,
  Copy,
  Download,
  FileCode,
  ImageDown,
  Image as ImageIcon,
  X,
} from "lucide-react";
import { Modal } from "../ui/Modal";
import { highlightVisualCode } from "../markdown/highlight";
import {
  downloadPngSnapshot,
  downloadSvgSnapshot,
  extractSvgMarkup,
  hasSvgSnapshot,
} from "./snapshot-actions";
import { readVisualPalette } from "./theme";
import type { MountResult, VisualRenderer, VisualTheme } from "./types";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
}

type CopiedKind = "code" | "svg" | null;

/** 图形大图弹窗：展示大图并提供代码查看、复制、导出等操作；沙箱类图形以更大尺寸重挂交互实例 */
export function VisualZoomModal({
  label,
  snapshotHtml,
  renderer,
  code,
  theme,
  onClose,
}: {
  label: string;
  snapshotHtml: string | null;
  renderer?: VisualRenderer;
  code?: string;
  theme: VisualTheme;
  onClose: () => void;
}) {
  const interactive = Boolean(renderer?.supportsInteractiveZoom && code);
  const [view, setView] = useState<"visual" | "code">("visual");
  const [copiedKind, setCopiedKind] = useState<CopiedKind>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(interactive);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!interactive || !renderer || !code || view !== "visual") {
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
        palette: readVisualPalette(theme, mountElement),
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
  }, [interactive, renderer, code, theme, view]);

  const highlightedCode = useMemo(
    () => (code !== undefined ? highlightVisualCode(code, renderer?.codeLanguage) : ""),
    [code, renderer?.codeLanguage],
  );
  const svgAvailable = useMemo(() => hasSvgSnapshot(snapshotHtml), [snapshotHtml]);
  const baseName = (renderer?.language ?? "runfold-visual").replace(/^runfoldviz-/, "runfold-");
  const hasCode = code !== undefined;

  const markCopied = (kind: Exclude<CopiedKind, null>) => {
    setCopiedKind(kind);
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKind(null), 1500);
  };

  const handleCopyCode = async () => {
    if (!code || !(await copyText(code))) {
      return;
    }
    markCopied("code");
  };

  const handleCopySvg = async () => {
    const svg = extractSvgMarkup(snapshotHtml);
    if (!svg || !(await copyText(svg))) {
      return;
    }
    markCopied("svg");
  };

  return (
    <Modal
      className="visual-zoom-overlay"
      ariaLabel={`${label} 图形放大查看`}
      onClose={onClose}
    >
      <div className="visual-zoom-dialog">
        <div className="visual-zoom-header">
          <div className="visual-zoom-heading">
            <span className="visual-zoom-title">{label}</span>
            {hasCode && (
              <div className="visual-view-toggle" role="group" aria-label="视图切换">
                <button
                  type="button"
                  className={view === "visual" ? "is-active" : undefined}
                  aria-pressed={view === "visual"}
                  onClick={() => setView("visual")}
                >
                  <ImageIcon size={11} strokeWidth={1.75} aria-hidden="true" />
                  <span>图形</span>
                </button>
                <button
                  type="button"
                  className={view === "code" ? "is-active" : undefined}
                  aria-pressed={view === "code"}
                  onClick={() => setView("code")}
                >
                  <Code size={11} strokeWidth={1.75} aria-hidden="true" />
                  <span>代码</span>
                </button>
              </div>
            )}
          </div>
          <div className="visual-zoom-actions">
            {hasCode && (
              <button
                type="button"
                className="visual-action"
                onClick={() => void handleCopyCode()}
                title={copiedKind === "code" ? "已复制代码" : "复制代码"}
                aria-label={copiedKind === "code" ? "已复制代码" : "复制代码"}
              >
                {copiedKind === "code" ? (
                  <Check size={14} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
              </button>
            )}
            {view === "visual" && snapshotHtml && svgAvailable && (
              <>
                <button
                  type="button"
                  className="visual-action"
                  onClick={() => void handleCopySvg()}
                  title={copiedKind === "svg" ? "已复制 SVG" : "复制 SVG"}
                  aria-label={copiedKind === "svg" ? "已复制 SVG" : "复制 SVG"}
                >
                  {copiedKind === "svg" ? (
                    <Check size={14} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <FileCode size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="visual-action"
                  onClick={() => {
                    if (snapshotHtml) downloadSvgSnapshot(snapshotHtml, baseName);
                  }}
                  title="下载 SVG"
                  aria-label="下载 SVG"
                >
                  <Download size={14} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </>
            )}
            {view === "visual" && snapshotHtml && (
              <button
                type="button"
                className="visual-action"
                onClick={() => {
                  void downloadPngSnapshot(
                    snapshotHtml,
                    baseName,
                    theme === "dark" ? "#1e1e1e" : "#ffffff",
                  ).catch(() => undefined);
                }}
                title="下载 PNG"
                aria-label="下载 PNG"
              >
                <ImageDown size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="visual-zoom-close"
              title="关闭（Esc）"
              aria-label="关闭"
              onClick={onClose}
            >
              <X size={16} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        </div>
        {view === "code" && hasCode ? (
          <div className="visual-zoom-code-wrap">
            <pre className="visual-source visual-zoom-code">
              <code
                className="hljs"
                dangerouslySetInnerHTML={{ __html: highlightedCode }}
              />
            </pre>
          </div>
        ) : (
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
                {error && snapshotHtml && (
                  <div
                    className="visual-zoom-fallback"
                    dangerouslySetInnerHTML={{ __html: snapshotHtml }}
                  />
                )}
              </>
            ) : (
              snapshotHtml && (
                <div
                  className="visual-zoom-static"
                  dangerouslySetInnerHTML={{ __html: snapshotHtml }}
                />
              )
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
