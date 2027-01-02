import { getVisualAssetUrl } from "../asset-url";
import { parseHeaderMeta } from "../header-meta";
import { readVisualTypography } from "../theme";
import type { MountResult, RenderContext, VisualRenderer } from "../types";

const READY_TIMEOUT_MS = 15_000;
const templateLoaders = new Map<string, Promise<string>>();

type SandboxMessage =
  | { type: "ready" }
  | { type: "result"; snapshot: string; height: number }
  | { type: "error"; message: string }
  | { type: "wheel"; deltaX: number; deltaY: number; deltaMode: number };

export interface SandboxRendererConfig {
  language: string;
  label: string;
  /** dist/visual 下导出的沙箱模板模块文件名，如 "frame.mjs" */
  templateFile: string;
  supportsInteractiveZoom?: boolean;
  codeLanguage?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSandboxMessage(data: unknown): SandboxMessage | null {
  if (!isRecord(data)) {
    return null;
  }
  if (data.type === "ready") {
    return { type: "ready" };
  }
  if (
    data.type === "result" &&
    typeof data.snapshot === "string" &&
    typeof data.height === "number" &&
    Number.isFinite(data.height)
  ) {
    return { type: "result", snapshot: data.snapshot, height: data.height };
  }
  if (data.type === "error" && typeof data.message === "string") {
    return { type: "error", message: data.message };
  }
  if (
    data.type === "wheel" &&
    typeof data.deltaX === "number" &&
    Number.isFinite(data.deltaX) &&
    typeof data.deltaY === "number" &&
    Number.isFinite(data.deltaY)
  ) {
    return {
      type: "wheel",
      deltaX: data.deltaX,
      deltaY: data.deltaY,
      deltaMode: typeof data.deltaMode === "number" ? data.deltaMode : 0,
    };
  }
  return null;
}

/** 查找包裹 iframe 的最近可滚动容器（会话消息流 .messages 或弹窗滚动区） */
function findScrollContainer(start: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = start.parentElement;
  while (current && current !== document.body) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      current.scrollHeight > current.clientHeight + 1
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return document.querySelector<HTMLElement>(".messages");
}

function applyForwardedWheel(scrollEl: HTMLElement, deltaX: number, deltaY: number, deltaMode: number): void {
  // deltaMode: 0=像素 1=行 2=页，统一换算成像素避免滚轮步长过小
  const unit = deltaMode === 1 ? 32 : deltaMode === 2 ? Math.max(1, scrollEl.clientHeight) : 1;
  scrollEl.scrollLeft += deltaX * unit;
  scrollEl.scrollTop += deltaY * unit;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function loadTemplate(file: string): Promise<string> {
  const url = getVisualAssetUrl(file);
  let pending = templateLoaders.get(url);
  if (!pending) {
    pending = import(/* @vite-ignore */ url)
      .then((module: { SANDBOX_FRAME_TEMPLATE?: unknown }) => {
        if (typeof module.SANDBOX_FRAME_TEMPLATE !== "string") {
          throw new Error("图形沙箱模板格式异常");
        }
        return module.SANDBOX_FRAME_TEMPLATE;
      })
      .catch((error) => {
        templateLoaders.delete(url);
        throw error;
      });
    templateLoaders.set(url, pending);
  }
  return pending;
}

function readParentCspNonce(): string | null {
  for (const meta of document.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')) {
    const content = meta.getAttribute("content") ?? "";
    const match = /'nonce-([^']+)'/.exec(content);
    if (match?.[1] && /^[A-Za-z0-9+/=_-]+$/.test(match[1])) {
      return match[1];
    }
  }
  return null;
}

/** 通过 srcdoc 注入沙箱页面并复用父页面 CSP nonce，避免直接导航到 webview 资源域名 */
function buildFrameSrcdoc(template: string, nonce: string | null): string {
  if (nonce) {
    return template.replaceAll("__RUNFOLD_NONCE__", nonce);
  }
  return template
    .replace("script-src 'nonce-__RUNFOLD_NONCE__'", "script-src 'unsafe-inline'")
    .replaceAll(' nonce="__RUNFOLD_NONCE__"', "");
}

export function createSandboxRenderer(config: SandboxRendererConfig): VisualRenderer {
  async function mount(
    container: HTMLElement,
    code: string,
    ctx: RenderContext,
  ): Promise<MountResult> {
    const frameTemplate = await loadTemplate(config.templateFile);
    if (ctx.signal.aborted) {
      throw new DOMException("渲染已取消", "AbortError");
    }
    const frameSrcdoc = buildFrameSrcdoc(frameTemplate, readParentCspNonce());
    const meta = parseHeaderMeta(code);
    const initialWidth = Math.max(120, Math.round(container.clientWidth || 640));
    const iframe = document.createElement("iframe");
    iframe.className = "visual-jsxgraph-frame";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("title", `${config.label} 交互图形`);
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.style.width = "100%";
    iframe.style.height = `${meta.height}px`;
    iframe.style.border = "0";
    iframe.style.display = "block";
    iframe.style.background = "transparent";
    iframe.srcdoc = frameSrcdoc;

    let disposed = false;
    let ready = false;
    let rendered = false;
    let latestSnapshot: string | null = null;
    let lastWidth = initialWidth;
    let resizeObserver: ResizeObserver | null = null;
    let resizeFrame: number | null = null;
    let readyTimer: number | null = null;
    let cleanup: () => void = () => undefined;

    const measureWidth = (): number => Math.round(container.clientWidth);

    const post = (message: unknown): void => {
      iframe.contentWindow?.postMessage(message, "*");
    };

    const mountPromise = new Promise<MountResult>((resolve, reject) => {
      let settled = false;

      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };

      const succeed = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({
          cleanup,
          getSnapshotHtml: () => latestSnapshot,
        });
      };

      const sendRender = (): void => {
        const width = Math.max(120, measureWidth() || initialWidth);
        const typography = readVisualTypography(container);
        lastWidth = width;
        post({
          type: "render",
          code,
          palette: ctx.palette,
          fontSize: typography.fontSize,
          fontFamily: typography.fontFamily,
          forwardWheel: !container.closest(".visual-zoom-overlay"),
          width,
          height: meta.height,
          bbox: meta.bbox,
        });
      };

      const handleResize = (): void => {
        if (disposed || !ready || !rendered || resizeFrame !== null) {
          return;
        }
        resizeFrame = window.requestAnimationFrame(() => {
          resizeFrame = null;
          const width = measureWidth();
          if (width <= 0 || width === lastWidth) {
            return;
          }
          lastWidth = Math.max(120, width);
          post({ type: "resize", width: lastWidth });
        });
      };

      const onMessage = (event: MessageEvent): void => {
        if (disposed || event.source !== iframe.contentWindow) {
          return;
        }
        const message = parseSandboxMessage(event.data);
        if (!message) {
          return;
        }
        if (message.type === "ready") {
          if (ready) {
            return;
          }
          ready = true;
          sendRender();
          return;
        }
        if (message.type === "wheel") {
          const scrollEl = findScrollContainer(container);
          if (scrollEl) {
            applyForwardedWheel(scrollEl, message.deltaX, message.deltaY, message.deltaMode);
          }
          return;
        }
        if (!ready) {
          return;
        }
        if (message.type === "result") {
          latestSnapshot = message.snapshot;
          const height = clamp(message.height, 120, 720);
          iframe.style.height = `${height}px`;
          container.dispatchEvent(
            new CustomEvent<string>("runfold-visual-snapshot", { detail: message.snapshot }),
          );
          if (!rendered) {
            rendered = true;
            if (readyTimer !== null) {
              window.clearTimeout(readyTimer);
              readyTimer = null;
            }
            succeed();
            resizeObserver = new ResizeObserver(handleResize);
            resizeObserver.observe(container);
          }
          return;
        }
        if (!rendered) {
          fail(new Error(message.message || `${config.label} 渲染失败`));
        }
      };

      const onAbort = (): void => {
        fail(new DOMException("渲染已取消", "AbortError"));
      };

      cleanup = () => {
        if (disposed) {
          return;
        }
        disposed = true;
        if (readyTimer !== null) {
          window.clearTimeout(readyTimer);
          readyTimer = null;
        }
        if (resizeFrame !== null) {
          window.cancelAnimationFrame(resizeFrame);
          resizeFrame = null;
        }
        resizeObserver?.disconnect();
        resizeObserver = null;
        window.removeEventListener("message", onMessage);
        ctx.signal.removeEventListener("abort", onAbort);
        if (ready) {
          post({ type: "cleanup" });
        }
        iframe.remove();
        latestSnapshot = null;
      };

      window.addEventListener("message", onMessage);
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      readyTimer = window.setTimeout(() => {
        if (!rendered) {
          fail(new Error(`${config.label} 沙箱加载超时`));
        }
      }, READY_TIMEOUT_MS);

      container.replaceChildren(iframe);
    });

    return mountPromise;
  }

  return {
    language: config.language,
    label: config.label,
    ...(config.supportsInteractiveZoom ? { supportsInteractiveZoom: true } : {}),
    ...(config.codeLanguage ? { codeLanguage: config.codeLanguage } : {}),
    mount,
  };
}
