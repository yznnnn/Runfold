import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Check, Copy, Download, FileCode, ImageDown, Maximize2, RefreshCw } from "lucide-react";
import { highlightVisualCode } from "../markdown/highlight";
import {
  downloadPngSnapshot,
  downloadSvgSnapshot,
  extractSvgMarkup,
  hasSvgSnapshot,
} from "./snapshot-actions";
import { readVisualPalette, useVisualTheme } from "./theme";
import type { MountResult, VisualRenderer } from "./types";
import { VisualZoomModal } from "./VisualZoomModal";

/** 当前 Markdown 所在步骤是否仍在流式输出 */
export const VisualStreamingContext = createContext(false);

type RenderStatus = "loading" | "ready" | "error";
type ViewMode = "visual" | "code";
type CopiedKind = "code" | "svg" | null;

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

export function VisualBlock({
  renderer,
  code,
}: {
  renderer: VisualRenderer;
  code: string;
}) {
  const isStreaming = useContext(VisualStreamingContext);
  const theme = useVisualTheme();
  const [status, setStatus] = useState<RenderStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<ViewMode>("visual");
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [copiedKind, setCopiedKind] = useState<CopiedKind>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const resultRef = useRef<MountResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedKeyRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const cleanupCurrent = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    resultRef.current?.cleanup();
    resultRef.current = null;
    mountRef.current?.replaceChildren();
    mountedKeyRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      resultRef.current?.cleanup();
      resultRef.current = null;
      mountedKeyRef.current = null;
      window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // 折叠的 details 或代码视图下容器不可见/宽度为零时，不初始化引擎
  useEffect(() => {
    if (isStreaming) {
      setVisible(false);
      return;
    }
    const target = stageRef.current;
    if (!target) {
      return;
    }
    let intersecting = typeof IntersectionObserver === "undefined";
    const update = () => {
      const hasSize =
        target.clientWidth > 0 &&
        target.getClientRects().length > 0 &&
        target.clientHeight > 0;
      const next = hasSize && intersecting;
      setVisible((previous) => (previous === next ? previous : next));
    };
    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              const entry = entries[entries.length - 1];
              intersecting = entry?.isIntersecting ?? false;
              update();
            },
            { threshold: 0 },
          )
        : null;
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(target);
    resizeObserver?.observe(target);
    update();
    return () => {
      observer?.disconnect();
      resizeObserver?.disconnect();
    };
  }, [isStreaming]);

  useEffect(() => {
    if (isStreaming) {
      return;
    }
    const mountElement = mountRef.current;
    if (!mountElement) {
      return;
    }
    const onSnapshot = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "string" && detail) {
        setSnapshot(detail);
      }
    };
    mountElement.addEventListener("runfold-visual-snapshot", onSnapshot);
    return () => mountElement.removeEventListener("runfold-visual-snapshot", onSnapshot);
  }, [isStreaming]);

  useEffect(() => {
    if (isStreaming) {
      cleanupCurrent();
      setStatus("loading");
      setError(null);
      setSnapshot(null);
      setView("visual");
      return;
    }
    if (!visible) {
      return;
    }
    const key = `${renderer.language}\u0000${theme}\u0000${retryNonce}\u0000${code}`;
    if (mountedKeyRef.current === key) {
      return;
    }
    cleanupCurrent();
    const mountElement = mountRef.current;
    if (!mountElement) {
      return;
    }
    mountedKeyRef.current = key;
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestSeqRef.current;
    setStatus("loading");
    setError(null);
    setSnapshot(null);
    setZoomOpen(false);
    const palette = readVisualPalette(theme);
    void renderer
      .mount(mountElement, code, { theme, signal: controller.signal, palette })
      .then((result) => {
        if (controller.signal.aborted || requestId !== requestSeqRef.current) {
          result.cleanup();
          return;
        }
        resultRef.current = result;
        setSnapshot(result.getSnapshotHtml?.() ?? null);
        setStatus("ready");
        setError(null);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || requestId !== requestSeqRef.current) {
          return;
        }
        if (reason instanceof DOMException && reason.name === "AbortError") {
          return;
        }
        const message =
          reason instanceof Error && reason.message
            ? reason.message
            : String(reason || "渲染失败");
        mountedKeyRef.current = null;
        setError(message);
        setStatus("error");
        setView("code");
      });
  }, [isStreaming, visible, renderer, theme, retryNonce, code, cleanupCurrent]);

  const highlightedCode = useMemo(
    () => highlightVisualCode(code, renderer.codeLanguage),
    [code, renderer.codeLanguage],
  );
  const svgAvailable = useMemo(() => hasSvgSnapshot(snapshot), [snapshot]);
  const baseName = renderer.language.replace(/^runfoldviz-/, "runfold-");

  const markCopied = (kind: Exclude<CopiedKind, null>) => {
    setCopiedKind(kind);
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKind(null), 1500);
  };

  const handleCopy = async () => {
    if (!code || !(await copyText(code))) {
      return;
    }
    markCopied("code");
  };

  const handleCopySvg = async () => {
    const svg = extractSvgMarkup(snapshot);
    if (!svg || !(await copyText(svg))) {
      return;
    }
    markCopied("svg");
  };

  const handleDownloadSvg = () => {
    if (snapshot) {
      downloadSvgSnapshot(snapshot, baseName);
    }
  };

  const handleDownloadPng = () => {
    if (!snapshot) {
      return;
    }
    void downloadPngSnapshot(snapshot, baseName, theme === "dark" ? "#1e1e1e" : "#ffffff").catch(
      () => undefined,
    );
  };

  const handleRetry = () => {
    setError(null);
    setView("visual");
    setRetryNonce((value) => value + 1);
  };

  const loading = status !== "ready" && status !== "error";

  return (
    <div
      className="visual-block"
      data-visual-language={renderer.language}
      data-visual-theme={theme}
    >
      <div className="visual-header">
        <span className="visual-lang">{renderer.label}</span>
        {!isStreaming && (
          <div className="visual-actions">
            <div className="visual-view-toggle" role="group" aria-label="视图切换">
              <button
                type="button"
                className={view === "visual" ? "is-active" : undefined}
                aria-pressed={view === "visual"}
                onClick={() => setView("visual")}
              >
                图形
              </button>
              <button
                type="button"
                className={view === "code" ? "is-active" : undefined}
                aria-pressed={view === "code"}
                onClick={() => setView("code")}
              >
                代码
              </button>
            </div>
            <button
              type="button"
              className="visual-action"
              onClick={handleCopy}
              title={copiedKind === "code" ? "已复制" : "复制代码"}
              aria-label={copiedKind === "code" ? "已复制" : "复制代码"}
            >
              {copiedKind === "code" ? (
                <Check size={12} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>
            {snapshot && svgAvailable && (
              <>
                <button
                  type="button"
                  className="visual-action"
                  onClick={handleCopySvg}
                  title={copiedKind === "svg" ? "已复制 SVG" : "复制 SVG"}
                  aria-label={copiedKind === "svg" ? "已复制 SVG" : "复制 SVG"}
                >
                  {copiedKind === "svg" ? (
                    <Check size={12} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <FileCode size={12} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="visual-action"
                  onClick={handleDownloadSvg}
                  title="下载 SVG"
                  aria-label="下载 SVG"
                >
                  <Download size={12} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </>
            )}
            {snapshot && (
              <button
                type="button"
                className="visual-action"
                onClick={handleDownloadPng}
                title="下载 PNG"
                aria-label="下载 PNG"
              >
                <ImageDown size={12} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
            {snapshot && view === "visual" && (
              <button
                type="button"
                className="visual-action"
                onClick={() => setZoomOpen(true)}
                title="全屏查看"
                aria-label="全屏查看"
              >
                <Maximize2 size={12} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>

      {!isStreaming && error && (
        <div className="visual-error" role="alert">
          <span className="visual-error-text">{error}</span>
          <button type="button" className="visual-retry" onClick={handleRetry}>
            <RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>重试</span>
          </button>
        </div>
      )}

      {isStreaming ? (
        <div className="visual-placeholder" role="status" aria-live="polite">
          <svg className="visual-placeholder-art" viewBox="0 0 160 60" aria-hidden="true">
            <path d="M8 46 C 34 12, 56 8, 78 30 S 122 52, 152 16" />
            <circle cx="8" cy="46" r="3" />
            <circle cx="152" cy="16" r="3" />
          </svg>
          <span>图形绘制中…</span>
        </div>
      ) : (
        <>
          <div
            ref={stageRef}
            className={loading ? "visual-stage is-loading" : "visual-stage"}
            style={{ display: view === "visual" ? undefined : "none" }}
          >
            <div ref={mountRef} className="visual-mount" />
            {loading && (
              <div className="visual-loading" role="status">
                图形渲染中…
              </div>
            )}
          </div>
          {snapshot && (
            <div
              className="visual-export-snapshot"
              hidden
              dangerouslySetInnerHTML={{ __html: snapshot }}
            />
          )}
        </>
      )}

      <pre
        className="visual-source"
        style={{ display: !isStreaming && view === "code" ? "block" : "none" }}
      >
        <code
          className="hljs"
          dangerouslySetInnerHTML={{ __html: highlightedCode }}
        />
      </pre>

      {zoomOpen && snapshot && (
        <VisualZoomModal
          label={renderer.label}
          snapshotHtml={snapshot}
          renderer={renderer}
          code={code}
          theme={theme}
          onClose={() => setZoomOpen(false)}
        />
      )}
    </div>
  );
}
