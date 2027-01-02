import { getVisualAssetUrl } from "../asset-url";
import { readVisualTypography, type VisualTypography } from "../theme";
import type { MountResult, RenderContext, VisualPalette, VisualRenderer } from "../types";

interface GraphvizInstance {
  dot: (source: string) => string;
}

interface GraphvizModule {
  Graphviz?: {
    load: () => Promise<GraphvizInstance>;
  };
}

const graphvizLoaders = new Map<string, Promise<GraphvizInstance>>();

function loadGraphviz(): Promise<GraphvizInstance> {
  const url = getVisualAssetUrl("dot.mjs");
  let pending = graphvizLoaders.get(url);
  if (!pending) {
    pending = import(/* @vite-ignore */ url)
      .then(async (module: GraphvizModule) => {
        if (typeof module.Graphviz?.load !== "function") {
          throw new Error("Graphviz 模块格式异常");
        }
        return module.Graphviz.load();
      })
      .catch((error) => {
        graphvizLoaders.delete(url);
        throw error;
      });
    graphvizLoaders.set(url, pending);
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
  return new Error("Graphviz 渲染失败");
}

function replacePaletteTokens(code: string, palette: VisualPalette): string {
  return code
    .replace(/\bPALETTE\.series\[(\d+)\]/g, (_match, index: string) => {
      const series = palette.series;
      const value = series[Number(index) % series.length];
      return value ?? palette.primary;
    })
    .replace(/\bPALETTE\.([a-zA-Z]+)\b/g, (_match, key: string) => {
      if (key === "series") {
        return _match;
      }
      const value = palette[key];
      return typeof value === "string" ? value : palette.text;
    });
}

/** 向图定义首行注入主题默认属性，模型未显式指定的字号/线条/文字色自动跟随会话字体与明暗主题 */
function injectThemeDefaults(
  code: string,
  palette: VisualPalette,
  typography: VisualTypography,
): string {
  const match = /\b((?:strict\s+)?(?:di)?graph)(?:\s+[^\{;]*)?\{/i.exec(code);
  if (!match) {
    return code;
  }
  // DOT 字号单位为 pt，SVG 坐标按 1pt=1.333px 换算，与容器内 px 字号保持一致
  const fontSizePt = (typography.fontSize * 0.75).toFixed(2);
  const insertAt = match.index + match[0].length;
  const defaults =
    `\n  graph [bgcolor="transparent", fontname="Helvetica", fontsize="${fontSizePt}", fontcolor="${palette.text}"];` +
    `\n  node [fontname="Helvetica", fontsize="${fontSizePt}", fontcolor="${palette.text}", color="${palette.nodeBorder}", fillcolor="${palette.nodeFill}"];` +
    `\n  edge [fontname="Helvetica", fontsize="${fontSizePt}", fontcolor="${palette.muted}", color="${palette.line}"];\n`;
  return code.slice(0, insertAt) + defaults + code.slice(insertAt);
}

/** 清理 Graphviz SVG 中的脚本、外链与事件属性，避免不可信 DOT 标签注入到主 DOM */
function sanitizeGraphvizSvg(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (
    !root ||
    root.tagName.toLowerCase() !== "svg" ||
    doc.getElementsByTagName("parsererror").length > 0
  ) {
    throw new Error("Graphviz 未能生成有效 SVG");
  }
  root
    .querySelectorAll("script, foreignObject, iframe, object, embed, image, video, audio, link")
    .forEach((element) => element.remove());
  for (const element of Array.from(root.querySelectorAll("*"))) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;
      if (name.startsWith("on")) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === "href" || name === "xlink:href" || name === "src") {
        if (!value.startsWith("#")) {
          element.removeAttribute(attribute.name);
        }
        continue;
      }
      if (
        /javascript:/i.test(value) ||
        /url\s*\(\s*['"]?(?:https?:|file:|javascript:)/i.test(value)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  return new XMLSerializer().serializeToString(root);
}

async function mount(
  container: HTMLElement,
  code: string,
  ctx: RenderContext,
): Promise<MountResult> {
  const graphviz = await loadGraphviz();
  if (ctx.signal.aborted) {
    throw abortError();
  }
  let wrapper: HTMLDivElement | null = null;
  let snapshot: string | null = null;
  try {
    const source = injectThemeDefaults(
      replacePaletteTokens(code, ctx.palette),
      ctx.palette,
      readVisualTypography(container),
    );
    const svg = graphviz.dot(source);
    if (ctx.signal.aborted) {
      throw abortError();
    }
    const sanitized = sanitizeGraphvizSvg(svg);
    wrapper = document.createElement("div");
    wrapper.className = "visual-mermaid visual-dot";
    wrapper.innerHTML = sanitized;
    const element = wrapper.querySelector("svg");
    if (element) {
      element.setAttribute("role", "img");
    }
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

export const dotRenderer: VisualRenderer = {
  language: "runfoldviz-dot",
  label: "Graphviz DOT",
  codeLanguage: "dot",
  mount,
};
