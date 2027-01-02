import { buildVisualPalette } from "../palette";
import type { VisualPalette } from "../types";

export type SandboxPalette = VisualPalette;

export type SandboxBbox = [number, number, number, number];

export interface SandboxEngineContext {
  container: HTMLElement;
  width: number;
  height: number;
  bbox: SandboxBbox;
  palette: SandboxPalette;
  fontSize: number;
  fontFamily: string;
  /** 是否将画布上的普通滚轮转交父页面滚动（内嵌会话为 true，放大弹窗内为 false） */
  forwardWheel: boolean;
  code: string;
  onChange: () => void;
}

export interface SandboxEngineInstance {
  bindings: Record<string, unknown>;
  snapshot: () => string | Promise<string>;
  afterExecute?: () => void | Promise<void>;
  resize?: (width: number, height: number) => void | Promise<void>;
  dispose?: () => void;
}

export interface SandboxEngineAdapter {
  create: (context: SandboxEngineContext) => SandboxEngineInstance | Promise<SandboxEngineInstance>;
}

const defaultPalette: SandboxPalette = buildVisualPalette("dark");

const container = document.getElementById("board") as HTMLDivElement;
const scriptNonce =
  document.currentScript?.nonce || document.currentScript?.getAttribute("nonce") || "";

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

window.setTimeout = trackedSetTimeout as typeof window.setTimeout;
window.clearTimeout = trackedClearTimeout as typeof window.clearTimeout;
window.setInterval = trackedSetInterval as typeof window.setInterval;
window.clearInterval = trackedClearInterval as typeof window.clearInterval;
window.requestAnimationFrame = trackedRequestAnimationFrame;
window.cancelAnimationFrame = trackedCancelAnimationFrame;

const TIMER_NAMES = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

const SHADOW_NAMES = [
  "window",
  "self",
  "globalThis",
  "parent",
  "top",
  "document",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "localStorage",
  "sessionStorage",
  "indexedDB",
] as const;

interface VisualHost {
  bindings: Record<string, unknown>;
  timeout: typeof trackedSetTimeout;
  clearTimeout: typeof trackedClearTimeout;
  interval: typeof trackedSetInterval;
  clearInterval: typeof trackedClearInterval;
  frame: typeof trackedRequestAnimationFrame;
  cancelFrame: typeof trackedCancelAnimationFrame;
  report: (error: unknown) => void;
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

function normalizeBbox(value: unknown): SandboxBbox {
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
  for (const [key, defaultValue] of Object.entries(defaultPalette)) {
    if (typeof defaultValue === "string" && typeof value[key] === "string" && value[key]) {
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
  return "图形渲染失败";
}

function buildUserScript(code: string, bindings: Record<string, unknown>): string {
  const bindingNames = Object.keys(bindings).filter(
    (name) =>
      /^[A-Za-z_$][\w$]*$/.test(name) &&
      name !== "__report" &&
      !(TIMER_NAMES as readonly string[]).includes(name) &&
      !(SHADOW_NAMES as readonly string[]).includes(name),
  );
  const params = [...bindingNames, ...TIMER_NAMES, ...SHADOW_NAMES, "__report"].join(", ");
  const values = [
    ...bindingNames.map((name) => `__host.bindings[${JSON.stringify(name)}]`),
    "__host.timeout",
    "__host.clearTimeout",
    "__host.interval",
    "__host.clearInterval",
    "__host.frame",
    "__host.cancelFrame",
    ...SHADOW_NAMES.map(() => "undefined"),
    "__host.report",
  ].join(",\n    ");
  return `;(function () {
  var __host = window.__runfoldVisualHost;
  (function (${params}) {
    "use strict";
    try {
${code}
    } catch (__err) {
      __report(__err);
    }
  })(
    ${values}
  );
})();`;
}

/** 以带 CSP nonce 的内联脚本执行模型代码，避免 eval/new Function，同时捕获语法与运行时错误 */
async function executeModelCode(
  code: string,
  bindings: Record<string, unknown>,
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
    bindings,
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
  script.textContent = buildUserScript(code, bindings);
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

export function startSandboxEngine(adapter: SandboxEngineAdapter): void {
  let current: SandboxEngineInstance | null = null;
  let currentHeight = 360;
  let generation = 0;
  let snapshotTimer: number | null = null;
  let lastSnapshot: string | null = null;

  const cancelSnapshotTimer = (): void => {
    if (snapshotTimer !== null) {
      nativeClearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
  };

  const disposeCurrent = (): void => {
    cancelSnapshotTimer();
    lastSnapshot = null;
    const instance = current;
    current = null;
    if (instance) {
      try {
        instance.dispose?.();
      } catch {
        // 忽略引擎清理异常，容器随后会整体清空
      }
    }
  };

  const scheduleSnapshot = (gen: number, instance: SandboxEngineInstance): void => {
    if (gen !== generation || instance !== current || snapshotTimer !== null) {
      return;
    }
    snapshotTimer = nativeSetTimeout(() => {
      snapshotTimer = null;
      void (async () => {
        if (gen !== generation || instance !== current) {
          return;
        }
        try {
          const snapshot = await instance.snapshot();
          if (gen !== generation || instance !== current) {
            return;
          }
          if (!snapshot || snapshot === lastSnapshot) {
            return;
          }
          lastSnapshot = snapshot;
          post({ type: "result", snapshot, height: currentHeight });
        } catch {
          // 交互过程中的瞬时序列化失败忽略，后续更新会继续同步
        }
      })();
    }, 80);
  };

  const handleRender = async (data: Record<string, unknown>): Promise<void> => {
    if (typeof data.code !== "string" || !data.code.trim()) {
      post({ type: "error", message: "图形代码为空" });
      return;
    }
    const requestedWidth = readNumber(data.width);
    const requestedHeight = readNumber(data.height);
    const width = clamp(requestedWidth ?? (container.clientWidth || 640), 120, 4000);
    const height = clamp(requestedHeight ?? 360, 120, 720);
    const bbox = normalizeBbox(data.bbox);
    const palette = sanitizePalette(data.palette);
    const fontSize = clamp(readNumber(data.fontSize) ?? 13, 9, 24);
    const fontFamily =
      typeof data.fontFamily === "string" && data.fontFamily.trim()
        ? data.fontFamily
        : '"Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    const code = data.code;
    document.body.style.fontSize = `${fontSize}px`;
    document.body.style.fontFamily = fontFamily;

    const gen = ++generation;
    clearTrackedTimers();
    disposeCurrent();
    container.replaceChildren();
    container.style.width = `${width}px`;
    container.style.height = `${height}px`;
    currentHeight = height;

    try {
      let instanceRef: SandboxEngineInstance | null = null;
      const instance = await adapter.create({
        container,
        width,
        height,
        bbox,
        palette,
        fontSize,
        fontFamily,
        forwardWheel: data.forwardWheel !== false,
        code,
        onChange: () => {
          if (instanceRef) {
            scheduleSnapshot(gen, instanceRef);
          }
        },
      });
      instanceRef = instance;
      if (gen !== generation) {
        try {
          instance.dispose?.();
        } catch {
          // 忽略过期实例清理异常
        }
        return;
      }
      current = instance;
      await executeModelCode(code, { ...instance.bindings, PALETTE: palette });
      if (gen !== generation) {
        return;
      }
      await instance.afterExecute?.();
      if (gen !== generation) {
        return;
      }
      const snapshot = await instance.snapshot();
      if (gen !== generation) {
        return;
      }
      lastSnapshot = snapshot;
      post({ type: "result", snapshot, height });
    } catch (error) {
      if (gen !== generation) {
        return;
      }
      disposeCurrent();
      container.replaceChildren();
      post({ type: "error", message: errorMessage(error) });
    }
  };

  const handleResize = async (data: Record<string, unknown>): Promise<void> => {
    const width = readNumber(data.width);
    if (!current || width === null) {
      return;
    }
    const nextWidth = clamp(width, 120, 4000);
    const instance = current;
    const gen = generation;
    try {
      container.style.width = `${nextWidth}px`;
      container.style.height = `${currentHeight}px`;
      await instance.resize?.(nextWidth, currentHeight);
      if (gen !== generation || instance !== current) {
        return;
      }
      const snapshot = await instance.snapshot();
      if (gen !== generation || instance !== current) {
        return;
      }
      lastSnapshot = snapshot;
      post({ type: "result", snapshot, height: currentHeight });
    } catch (error) {
      if (gen === generation) {
        post({ type: "error", message: errorMessage(error) });
      }
    }
  };

  const handleCleanup = (): void => {
    generation += 1;
    clearTrackedTimers();
    disposeCurrent();
    container.replaceChildren();
  };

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
      void handleResize(data);
    } else if (data.type === "cleanup") {
      handleCleanup();
    }
  });

  post({ type: "ready" });
}
