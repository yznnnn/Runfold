import type {
  SandboxBbox,
  SandboxEngineAdapter,
  SandboxPalette,
} from "../sandbox-client";

interface JxgBoard {
  canvasWidth: number;
  canvasHeight: number;
  containerObj: HTMLElement;
  fullUpdate: () => void;
  on?: (event: string, handler: () => void) => void;
  resizeContainer: (
    width: number,
    height: number,
    dontSetCssWidthAndHeight?: boolean,
    dontSetBoundingBox?: boolean,
  ) => JxgBoard;
}

interface JxgGlobal {
  JSXGraph: {
    initBoard: (container: string, attributes: Record<string, unknown>) => JxgBoard;
    freeBoard: (board: JxgBoard) => void;
  };
  Options: Record<string, any>;
}

/** 将当前主题色板写入 JSXGraph 全局默认项，避免未显式指定颜色的坐标轴/文字/滑块在深色主题下不可读 */
function applyThemeOptions(
  optionsRoot: Record<string, any>,
  palette: SandboxPalette,
  fontSize: number,
): void {
  const defaultAxes = optionsRoot.board?.defaultAxes;
  if (defaultAxes) {
    for (const key of ["x", "y"] as const) {
      const ticks = defaultAxes[key]?.ticks;
      if (ticks) {
        ticks.strokeColor = palette.line;
        ticks.highlightStrokeColor = palette.text;
        ticks.strokeOpacity = 1;
        ticks.minorHeight = 5;
        ticks.majorHeight = 10;
        if (ticks.label) {
          ticks.label.strokeColor = palette.muted;
        }
      }
    }
  }
  if (optionsRoot.text) {
    optionsRoot.text.strokeColor = palette.text;
    optionsRoot.text.highlightStrokeColor = palette.text;
    optionsRoot.text.fontSize = fontSize;
    // 使用 SVG <text> 渲染文字，保证静态 SVG 快照与导出 HTML 完整保留标签
    optionsRoot.text.display = "internal";
  }
  if (optionsRoot.label) {
    optionsRoot.label.strokeColor = palette.text;
    optionsRoot.label.highlightStrokeColor = palette.text;
  }
  if (optionsRoot.point) {
    optionsRoot.point.strokeColor = palette.primary;
    optionsRoot.point.fillColor = palette.primary;
  }
  if (optionsRoot.line) {
    optionsRoot.line.strokeColor = palette.line;
  }
  const slider = optionsRoot.slider;
  if (slider) {
    if (slider.baseline) {
      slider.baseline.strokeColor = palette.muted;
      slider.baseline.highlightStrokeColor = palette.text;
    }
    if (slider.highline) {
      slider.highline.strokeColor = palette.primary;
      slider.highline.highlightStrokeColor = palette.primary;
    }
    if (slider.ticks) {
      slider.ticks.strokeColor = palette.muted;
      if (slider.ticks.label) {
        slider.ticks.label.strokeColor = palette.muted;
      }
    }
    if (slider.label) {
      slider.label.strokeColor = palette.text;
    }
  }
}

function serializeBoardSvg(current: JxgBoard): string {
  const svg = current.containerObj.querySelector("svg");
  if (!svg) {
    throw new Error("JSXGraph 未生成 SVG 画布");
  }
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.style.removeProperty("width");
  clone.style.removeProperty("height");
  const width = Math.round(current.canvasWidth);
  const height = Math.round(current.canvasHeight);
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  if (!clone.getAttribute("viewBox")) {
    clone.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  return clone.outerHTML;
}

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

export const jsxgraphEngine: SandboxEngineAdapter = {
  create(context) {
    const container = context.container;
    const JXG = (window as unknown as { JXG?: JxgGlobal }).JXG;
    if (!JXG) {
      throw new Error("JSXGraph 引擎未加载");
    }
    container.classList.add("runfold-jxg-board");
    // 每次沙箱实例使用唯一画板 id，使导出的多张 SVG 快照内部 id 不冲突
    const boardContainerId = `runfold-jxg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    container.id = boardContainerId;
    applyThemeOptions(JXG.Options, context.palette, context.fontSize);
    // 模型若自行创建 axis，则关闭宿主默认坐标轴，避免双坐标轴与重复刻度
    const hasCustomAxes = /\.create\s*\(\s*['"`]axis['"`]/i.test(stripComments(context.code));
    const board = JXG.JSXGraph.initBoard(boardContainerId, {
      boundingbox: [...context.bbox] as SandboxBbox,
      axis: hasCustomAxes
        ? false
        : { strokeColor: context.palette.line, fillColor: context.palette.muted },
      grid: false,
      showCopyright: false,
      showNavigation: false,
      keepAspectRatio: false,
      renderer: "svg",
      resize: { enabled: false },
      pan: { enabled: false },
      zoom: { enabled: false },
    });

    return {
      bindings: { board, JXG },
      snapshot() {
        return serializeBoardSvg(board);
      },
      afterExecute() {
        board.on?.("update", context.onChange);
        board.fullUpdate();
      },
      resize(width, height) {
        board.resizeContainer(width, height, false, false);
        board.fullUpdate();
      },
      dispose() {
        JXG.JSXGraph.freeBoard(board);
        container.replaceChildren();
      },
    };
  },
};
