import { getVisualAssetUrl } from "../asset-url";
import { buildMermaidThemeVariables } from "../mermaid-theme";
import { readVisualTypography } from "../theme";
import type { MountResult, RenderContext, VisualRenderer } from "../types";

interface MermaidRenderResult {
  svg: string;
  bindFunctions?: (element: Element) => void;
}

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<MermaidRenderResult>;
}

const mermaidLoaders = new Map<string, Promise<MermaidApi>>();
let renderSequence = 0;

function loadMermaid(): Promise<MermaidApi> {
  const url = getVisualAssetUrl("mermaid.mjs");
  let pending = mermaidLoaders.get(url);
  if (!pending) {
    pending = import(/* @vite-ignore */ url)
      .then((module: { default?: MermaidApi } & Partial<MermaidApi>) => {
        const api = module.default ?? (module as MermaidApi);
        if (typeof api.initialize !== "function" || typeof api.render !== "function") {
          throw new Error("Mermaid 模块格式异常");
        }
        return api;
      })
      .catch((error) => {
        mermaidLoaders.delete(url);
        throw error;
      });
    mermaidLoaders.set(url, pending);
  }
  return pending;
}

function cleanupMermaidArtifacts(id: string): void {
  for (const candidate of [id, `d${id}`]) {
    document.getElementById(candidate)?.remove();
  }
}

function abortError(): DOMException {
  return new DOMException("渲染已取消", "AbortError");
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === "string") {
    return new Error(error);
  }
  return new Error("Mermaid 渲染失败");
}

async function mount(
  container: HTMLElement,
  code: string,
  ctx: RenderContext,
): Promise<MountResult> {
  const mermaid = await loadMermaid();
  if (ctx.signal.aborted) {
    throw abortError();
  }

  const typography = readVisualTypography(container);
  const id = `runfold-mermaid-${++renderSequence}`;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    fontSize: `${typography.fontSize}px`,
    fontFamily: typography.fontFamily,
    themeVariables: {
      ...buildMermaidThemeVariables(ctx.palette, ctx.theme),
      fontSize: `${typography.fontSize}px`,
      fontFamily: typography.fontFamily,
    },
  });

  let snapshot: string | null = null;
  let wrapper: HTMLDivElement | null = null;
  try {
    const result = await mermaid.render(id, code);
    if (ctx.signal.aborted) {
      cleanupMermaidArtifacts(id);
      throw abortError();
    }
    wrapper = document.createElement("div");
    wrapper.className = "visual-mermaid";
    wrapper.innerHTML = result.svg;
    const svg = wrapper.querySelector("svg");
    if (svg) {
      // 保留 Mermaid 固有 max-width 上限（不放大超过自然宽度），窄屏时按 100% 收缩，避免文字被拉伸放大
      if (!svg.style.maxWidth) {
        const viewBoxWidth = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/)[2];
        const naturalWidth = Number.parseFloat(viewBoxWidth ?? "");
        if (Number.isFinite(naturalWidth) && naturalWidth > 0) {
          svg.style.maxWidth = `${naturalWidth}px`;
        }
      }
      svg.style.width = "100%";
      svg.style.height = "auto";
      svg.setAttribute("role", "img");
    }
    result.bindFunctions?.(wrapper);
    cleanupMermaidArtifacts(id);
    container.replaceChildren(wrapper);
    snapshot = wrapper.innerHTML;
    container.dispatchEvent(
      new CustomEvent<string>("runfold-visual-snapshot", { detail: snapshot }),
    );
  } catch (error) {
    cleanupMermaidArtifacts(id);
    wrapper?.remove();
    throw normalizeError(error);
  }

  const mountedWrapper = wrapper;
  let disposed = false;
  return {
    cleanup() {
      if (disposed) {
        return;
      }
      disposed = true;
      mountedWrapper.remove();
      cleanupMermaidArtifacts(id);
      snapshot = null;
    },
    getSnapshotHtml() {
      return disposed ? null : snapshot;
    },
  };
}

export const mermaidRenderer: VisualRenderer = {
  language: "runfoldviz-mermaid",
  label: "Mermaid",
  codeLanguage: "mermaid",
  mount,
};
