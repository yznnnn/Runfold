import { getVisualAssetUrl } from "../asset-url";
import { parseHeaderMeta } from "../header-meta";
import { readVisualTypography } from "../theme";
import type { MountResult, RenderContext, VisualPalette, VisualRenderer } from "../types";

interface SmilesDrawerInstance {
  draw: (tree: unknown, target: SVGElement, themeName: string) => SVGElement;
}

interface SmilesDrawerApi {
  parse: (
    smiles: string,
    success: (tree: unknown) => void,
    error?: (error: unknown) => void,
  ) => void;
  SvgDrawer: new (options: Record<string, unknown>) => SmilesDrawerInstance;
}

const smilesLoaders = new Map<string, Promise<SmilesDrawerApi>>();

function loadSmilesDrawer(): Promise<SmilesDrawerApi> {
  const url = getVisualAssetUrl("smiles.mjs");
  let pending = smilesLoaders.get(url);
  if (!pending) {
    pending = import(/* @vite-ignore */ url)
      .then((module: { default?: SmilesDrawerApi } & Partial<SmilesDrawerApi>) => {
        const api = module.default ?? (module as SmilesDrawerApi);
        if (typeof api.parse !== "function" || typeof api.SvgDrawer !== "function") {
          throw new Error("SmilesDrawer 模块格式异常");
        }
        return api;
      })
      .catch((error) => {
        smilesLoaders.delete(url);
        throw error;
      });
    smilesLoaders.set(url, pending);
  }
  return pending;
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
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) {
      return new Error(message);
    }
  }
  return new Error("SMILES 解析失败");
}

/** 提取代码中的 SMILES：忽略 // 注释与空白行，支持用 . 连接的多组分结构 */
function extractSmiles(code: string): string {
  const smiles = code
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, "").trim())
    .filter(Boolean)
    .join("")
    .replace(/\s+/g, "");
  if (!smiles) {
    throw new Error("SMILES 代码为空");
  }
  return smiles;
}

function parseSmiles(api: SmilesDrawerApi, smiles: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      api.parse(
        smiles,
        (tree) => {
          if (!settled) {
            settled = true;
            resolve(tree);
          }
        },
        (error) => {
          if (!settled) {
            settled = true;
            reject(normalizeError(error));
          }
        },
      );
    } catch (error) {
      if (!settled) {
        settled = true;
        reject(normalizeError(error));
      }
    }
  });
}

/** 元素配色沿用化学惯例（O 红 / N 蓝 / S 黄 / 卤素绿 / P、Br 橙），色值取自统一色板以保证明暗可读性 */
function buildTheme(palette: VisualPalette): Record<string, string> {
  const series = palette.series;
  const orange = series[1] ?? palette.primary;
  return {
    FOREGROUND: palette.text,
    BACKGROUND: "transparent",
    C: palette.text,
    H: palette.muted,
    O: palette.danger,
    N: series[0] ?? palette.primary,
    F: palette.success,
    CL: palette.success,
    BR: orange,
    I: series[3] ?? palette.primary,
    P: orange,
    S: palette.warning,
    B: orange,
    SI: orange,
  };
}

function fitSvgSize(svg: SVGElement, container: HTMLElement, maxHeight: number): void {
  const viewBox = svg
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const containerWidth = Math.round(container.clientWidth || 640);
  let width = Math.min(900, Math.max(280, containerWidth));
  let height = maxHeight;
  if (viewBox && viewBox.length === 4 && viewBox[2]! > 0 && viewBox[3]! > 0) {
    const aspect = viewBox[2]! / viewBox[3]!;
    if (width / aspect > maxHeight) {
      height = maxHeight;
      width = Math.max(180, Math.round(height * aspect));
    } else {
      height = Math.max(120, Math.round(width / aspect));
    }
  }
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
}

async function mount(
  container: HTMLElement,
  code: string,
  ctx: RenderContext,
): Promise<MountResult> {
  const api = await loadSmilesDrawer();
  if (ctx.signal.aborted) {
    throw abortError();
  }
  let wrapper: HTMLDivElement | null = null;
  let snapshot: string | null = null;
  try {
    const smiles = extractSmiles(code);
    const tree = await parseSmiles(api, smiles);
    if (ctx.signal.aborted) {
      throw abortError();
    }
    const meta = parseHeaderMeta(code);
    const theme = buildTheme(ctx.palette);
    const drawer = new api.SvgDrawer({
      width: 640,
      height: meta.height,
      padding: 18,
      bondLength: 32,
      bondThickness: 1.1,
      fontSizeLarge: 12,
      fontSizeSmall: 4,
      compactDrawing: true,
      fontFamily: readVisualTypography(container).fontFamily,
      themes: { light: theme, dark: theme },
    });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg") as SVGSVGElement;
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    svg.setAttribute("width", "640");
    svg.setAttribute("height", String(meta.height));
    drawer.draw(tree, svg, ctx.theme);
    fitSvgSize(svg, container, meta.height);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `分子结构 ${smiles}`);
    wrapper = document.createElement("div");
    wrapper.className = "visual-mermaid visual-smiles";
    wrapper.appendChild(svg);
    container.replaceChildren(wrapper);
    snapshot = wrapper.innerHTML;
    container.dispatchEvent(
      new CustomEvent<string>("runfold-visual-snapshot", { detail: snapshot }),
    );
  } catch (error) {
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
      snapshot = null;
    },
    getSnapshotHtml() {
      return disposed ? null : snapshot;
    },
  };
}

export const smilesRenderer: VisualRenderer = {
  language: "runfoldviz-smiles",
  label: "SMILES",
  mount,
};
