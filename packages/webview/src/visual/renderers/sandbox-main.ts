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

interface SandboxPalette {
  primary: string;
  text: string;
  muted: string;
  success: string;
  warning: string;
  danger: string;
  series: string[];
  [key: string]: string | string[];
}

const container = document.getElementById("board") as HTMLDivElement;
// 每次沙箱实例使用唯一画板 id，使导出的多张 SVG 快照内部 id 不冲突
const boardContainerId = `runfold-jxg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
container.id = boardContainerId;
const JXG = (window as unknown as { JXG?: JxgGlobal }).JXG;
// 复用宿主 CSP 的 nonce，用于动态注入执行模型脚本
const scriptNonce =
  document.currentScript?.nonce || document.currentScript?.getAttribute("nonce") || "";
const defaultPalette: SandboxPalette = {
  primary: "#0e639c",
  text: "#1f1f1f",
  muted: "#6b6b6b",
  success: "#388a34",
  warning: "#bf8803",
  danger: "#c72e2e",
  series: ["#0066bf", "#2e7d32", "#ef6c00", "#8e24aa", "#00838f"],
};

const nativeSetTimeout = window.setTimeout.bind(window);
const nativeClearTimeout = window.clearTimeout.bind(window);
const nativeSetInterval = window.setInterval.bind(window);
const nativeClearInterval = window.clearInterval.bind(window);
const nativeRequestAnimationFrame = window.requestAnimationFrame.bind(window);
const nativeCancelAnimationFrame = window.cancelAnimationFrame.bind(window);

const timeouts = new Set<number>();
const intervals = new Set<number>();
const animationFrames = new Set<number>();

const trackedSetTimeout = (handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
  if (typeof handler !== "function") {
    return 0;
  }
  const id = nativeSetTimeout(() => {
    timeouts.delete(id);
    handler(...args);
  }, timeout);
  timeouts.add(id);
  return id;
};

const trackedClearTimeout = (id?: number): void => {
  if (id === undefined) {
    return;
  }
  timeouts.delete(id);
  nativeClearTimeout(id);
};

const trackedSetInterval = (handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
  if (typeof handler !== "function") {
    return 0;
  }
  const id = nativeSetInterval(() => handler(...args), timeout);
  intervals.add(id);
  return id;
};

const trackedClearInterval = (id?: number): void => {
  if (id === undefined) {
    return;
  }
  intervals.delete(id);
  nativeClearInterval(id);
};

const trackedRequestAnimationFrame = (callback: FrameRequestCallback): number => {
  const id = nativeRequestAnimationFrame((time) => {
    animationFrames.delete(id);
    callback(time);
  });
  animationFrames.add(id);
  return id;
};

const trackedCancelAnimationFrame = (id: number): void => {
  animationFrames.delete(id);
  nativeCancelAnimationFrame(id);
};

// 同步覆盖全局计时器，避免模型通过 globalThis 绕过注入参数残留后台任务
window.setTimeout = trackedSetTimeout as typeof window.setTimeout;
window.clearTimeout = trackedClearTimeout as typeof window.clearTimeout;
window.setInterval = trackedSetInterval as typeof window.setInterval;
window.clearInterval = trackedClearInterval as typeof window.clearInterval;
window.requestAnimationFrame = trackedRequestAnimationFrame;
window.cancelAnimationFrame = trackedCancelAnimationFrame;

let board: JxgBoard | null = null;
let snapshotTimer: number | null = null;
let lastSentSnapshot: string | null = null;
let renderGeneration = 0;

interface VisualHost {
  board: JxgBoard;
  JXG: JxgGlobal;
  palette: SandboxPalette;
  timeout: typeof trackedSetTimeout;
  clearTimeout: typeof trackedClearTimeout;
  interval: typeof trackedSetInterval;
  clearInterval: typeof trackedClearInterval;
  frame: typeof trackedRequestAnimationFrame;
  cancelFrame: typeof trackedCancelAnimationFrame;
  report: (error: unknown) => void;
}

function buildUserScript(code: string): string {
  return `;(function () {
  var __host = window.__runfoldVisualHost;
  (function (board, JXG, PALETTE, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, cancelAnimationFrame, window, self, globalThis, parent, top, document, fetch, XMLHttpRequest, WebSocket, localStorage, sessionStorage, indexedDB, __report) {
    "use strict";
    try {
${code}
    } catch (__err) {
      __report(__err);
    }
  })(
    __host.board,
    __host.JXG,
    __host.palette,
    __host.timeout,
    __host.clearTimeout,
    __host.interval,
    __host.clearInterval,
    __host.frame,
    __host.cancelFrame,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    __host.report
  );
})();`;
}

/** 以带 CSP nonce 的内联脚本执行模型代码，避免 eval/new Function，同时捕获语法与运行时错误 */
async function executeModelCode(
  code: string,
  palette: SandboxPalette,
  activeBoard: JxgBoard,
): Promise<void> {
  let hostError: unknown = null;
  let windowError: Error | null = null;
  const onError = (event: ErrorEvent) => {
    if (!windowError) {
      windowError =
        event.error instanceof Error
          ? event.error
          : new Error(event.message || "脚本语法错误");
    }
    event.preventDefault();
  };
  const host: VisualHost = {
    board: activeBoard,
    JXG: JXG as JxgGlobal,
    palette,
    timeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    interval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    frame: trackedRequestAnimationFrame,
    cancelFrame: trackedCancelAnimationFrame,
    report: (error) => {
      hostError = error;
    },
  };
  const hostWindow = window as unknown as Record<string, unknown>;
  const previousHost = hostWindow.__runfoldVisualHost;
  hostWindow.__runfoldVisualHost = host;
  window.addEventListener("error", onError);
  const script = document.createElement("script");
  if (scriptNonce) {
    script.setAttribute("nonce", scriptNonce);
  }
  script.textContent = buildUserScript(code);
  document.body.appendChild(script);
  script.remove();
  await new Promise<void>((resolve) => {
    nativeSetTimeout(resolve, 0);
  });
  window.removeEventListener("error", onError);
  if (previousHost === undefined) {
    delete hostWindow.__runfoldVisualHost;
  } else {
    hostWindow.__runfoldVisualHost = previousHost;
  }
  if (hostError) {
    throw hostError instanceof Error ? hostError : new Error(errorMessage(hostError));
  }
  if (windowError) {
    throw windowError;
  }
}

function cancelSnapshotTimer(): void {
  if (snapshotTimer !== null) {
    nativeClearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeBbox(value: unknown): [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4) {
    return [-5, 5, 5, -5];
  }
  const numbers = value.map(readNumber);
  if (numbers.some((item) => item === null)) {
    return [-5, 5, 5, -5];
  }
  let [left, top, right, bottom] = numbers as number[];
  if (left! > right!) {
    [left, right] = [right, left];
  }
  if (top! < bottom!) {
    [top, bottom] = [bottom, top];
  }
  if (left! === right! || top! === bottom!) {
    return [-5, 5, 5, -5];
  }
  return [left!, top!, right!, bottom!];
}

function sanitizePalette(value: unknown): SandboxPalette {
  const palette: SandboxPalette = {
    ...defaultPalette,
    series: [...defaultPalette.series],
  };
  if (!isRecord(value)) {
    return palette;
  }
  for (const key of ["primary", "text", "muted", "success", "warning", "danger"] as const) {
    if (typeof value[key] === "string" && value[key]) {
      palette[key] = value[key];
    }
  }
  if (Array.isArray(value.series)) {
    const series = value.series.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    if (series.length > 0) {
      palette.series = series;
    }
  }
  return palette;
}

function clearTrackedTimers(): void {
  for (const id of timeouts) {
    nativeClearTimeout(id);
  }
  for (const id of intervals) {
    nativeClearInterval(id);
  }
  for (const id of animationFrames) {
    nativeCancelAnimationFrame(id);
  }
  timeouts.clear();
  intervals.clear();
  animationFrames.clear();
}

function freeCurrentBoard(): void {
  renderGeneration += 1;
  cancelSnapshotTimer();
  lastSentSnapshot = null;
  if (!board) {
    return;
  }
  const current = board;
  board = null;
  try {
    JXG?.JSXGraph.freeBoard(current);
  } catch {
    // 忽略引擎清理异常，容器随后会整体清空
  }
}

function post(message: Record<string, unknown>): void {
  window.parent.postMessage(message, "*");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  return "JSXGraph 渲染失败";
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

/** 将当前主题色板写入 JSXGraph 全局默认项，避免未显式指定颜色的坐标轴/文字/滑块在深色主题下不可读 */
function applyThemeOptions(optionsRoot: Record<string, any>, palette: SandboxPalette): void {
  const defaultAxes = optionsRoot.board?.defaultAxes;
  if (defaultAxes) {
    for (const key of ["x", "y"] as const) {
      const ticks = defaultAxes[key]?.ticks;
      if (ticks) {
        ticks.strokeColor = palette.muted;
        ticks.highlightStrokeColor = palette.muted;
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
    // 使用 SVG <text> 渲染文字，保证静态 SVG 快照与导出 HTML 完整保留标签
    optionsRoot.text.display = "internal";
  }
  if (optionsRoot.label) {
    optionsRoot.label.strokeColor = palette.text;
    optionsRoot.label.highlightStrokeColor = palette.text;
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

async function handleRender(data: Record<string, unknown>): Promise<void> {
  if (typeof data.code !== "string" || !data.code.trim()) {
    post({ type: "error", message: "图形代码为空" });
    return;
  }
  const requestedWidth = readNumber(data.width);
  const requestedHeight = readNumber(data.height);
  const width = clamp(
    requestedWidth ?? (container.clientWidth || 640),
    120,
    4000,
  );
  const height = clamp(requestedHeight ?? 360, 120, 720);
  const bbox = normalizeBbox(data.bbox);
  const palette = sanitizePalette(data.palette);
  const code = data.code;

  clearTrackedTimers();
  freeCurrentBoard();
  const generation = renderGeneration;
  container.replaceChildren();
  container.style.width = `${width}px`;
  container.style.height = `${height}px`;

  try {
    if (!JXG) {
      throw new Error("JSXGraph 引擎未加载");
    }
    applyThemeOptions(JXG.Options, palette);
    const activeBoard = JXG.JSXGraph.initBoard(boardContainerId, {
      boundingbox: [...bbox],
      axis: { strokeColor: palette.muted, fillColor: palette.muted },
      grid: false,
      showCopyright: false,
      showNavigation: false,
      keepAspectRatio: false,
      renderer: "svg",
      resize: { enabled: false },
      pan: { enabled: false },
      zoom: { enabled: false },
    });
    board = activeBoard;
    await executeModelCode(code, palette, activeBoard);
    if (generation !== renderGeneration || activeBoard !== board) {
      return;
    }
    activeBoard.fullUpdate();
    const svg = serializeBoardSvg(activeBoard);
    lastSentSnapshot = svg;
    post({ type: "result", svg, height });
    // 拖动滑块/点时同步最新静态快照，供导出 HTML 呈现当前状态
    activeBoard.on?.("update", () => {
      if (activeBoard !== board || snapshotTimer !== null) {
        return;
      }
      snapshotTimer = nativeSetTimeout(() => {
        snapshotTimer = null;
        if (activeBoard !== board) {
          return;
        }
        try {
          const nextSvg = serializeBoardSvg(activeBoard);
          if (nextSvg === lastSentSnapshot) {
            return;
          }
          lastSentSnapshot = nextSvg;
          post({ type: "result", svg: nextSvg, height: activeBoard.canvasHeight });
        } catch {
          // 拖动过程中的瞬时序列化失败忽略，下一次更新会继续同步
        }
      }, 80);
    });
  } catch (error) {
    if (generation !== renderGeneration) {
      return;
    }
    freeCurrentBoard();
    container.replaceChildren();
    post({ type: "error", message: errorMessage(error) });
  }
}

function handleResize(data: Record<string, unknown>): void {
  const width = readNumber(data.width);
  if (!board || width === null) {
    return;
  }
  const nextWidth = clamp(width, 120, 4000);
  try {
    const height = board.canvasHeight;
    board.resizeContainer(nextWidth, height, false, false);
    board.fullUpdate();
    const svg = serializeBoardSvg(board);
    lastSentSnapshot = svg;
    post({ type: "result", svg, height });
  } catch (error) {
    post({ type: "error", message: errorMessage(error) });
  }
}

function handleCleanup(): void {
  clearTrackedTimers();
  freeCurrentBoard();
  container.replaceChildren();
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) {
    return;
  }
  const data: unknown = event.data;
  if (!isRecord(data)) {
    return;
  }
  if (data.type === "render") {
    void handleRender(data);
  } else if (data.type === "resize") {
    handleResize(data);
  } else if (data.type === "cleanup") {
    handleCleanup();
  }
});

post({ type: "ready" });
