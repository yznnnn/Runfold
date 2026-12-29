import type { ToolDefinition, ToolExecutionResult } from "@runfold/agent-core";
import type { ComputerDriverManager } from "../../computer/driver-manager.ts";
import { formatMcpResult } from "../../mcp/tool-adapter.ts";
import {
  computerToolSpecs,
  getComputerToolPermission,
  isComputerObservationSpecName,
} from "./specs.ts";

export interface ComputerToolsOptions {
  manager: ComputerDriverManager;
  sessionId: string;
  supportsVision?: boolean;
}

const UPSTREAM_BY_EXPOSED: Record<string, string> = {
  computer_list_apps: "list_apps",
  computer_list_windows: "list_windows",
  computer_screenshot: "get_desktop_state",
  computer_window_state: "get_window_state",
  computer_launch_app: "launch_app",
  computer_bring_to_front: "bring_to_front",
  computer_click: "click",
  computer_type_text: "type_text",
  computer_press_key: "press_key",
  computer_set_value: "set_value",
  computer_scroll: "scroll",
  computer_drag: "drag",
  computer_run_steps: "run_steps",
};

const BATCH_TOOL_NAMES = new Set([
  "click",
  "hover",
  "set_value",
  "type_text",
  "press_key",
  "scroll",
  "drag",
]);

const DELIVERY_MODES = new Set(["background", "foreground"]);
const BUTTONS = new Set(["left", "right", "middle"]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

interface MapOptions {
  forBatch?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function integerInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items.length > 0 ? items : undefined;
}

export function normalizeTarget(
  value: unknown,
  options: { windowOnly?: boolean; requireWindowId?: boolean } = {},
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error("参数 target 必须是对象，例如 {kind:\"desktop\",display_id:\"primary\"}。");
  }
  if (value.kind === "window") {
    const pid = finiteNumber(value.pid);
    if (pid === undefined) {
      throw new Error('target.kind 为 "window" 时必须提供有效的数字 pid。');
    }
    const windowId = value.window_id !== undefined ? finiteNumber(value.window_id) : undefined;
    if (options.requireWindowId && windowId === undefined) {
      throw new Error("该工具要求 target 同时提供有效的 window_id。");
    }
    return {
      kind: "window",
      pid: Math.round(pid),
      ...(windowId !== undefined ? { window_id: Math.round(windowId) } : {}),
    };
  }
  if (value.kind === "desktop") {
    if (options.windowOnly) {
      throw new Error('该工具的 target.kind 必须为 "window" 并提供 pid / window_id。');
    }
    return { kind: "desktop", display_id: nonEmptyString(value.display_id) ?? "primary" };
  }
  throw new Error('target.kind 必须是 "window" 或 "desktop"。');
}

function mapCoordinateSpace(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const width = finiteNumber(value.width);
  const height = finiteNumber(value.height);
  return width !== undefined && height !== undefined && width > 0 && height > 0
    ? { width: Math.round(width), height: Math.round(height) }
    : undefined;
}

function mapRegion(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const x = finiteNumber(value.x);
  const y = finiteNumber(value.y);
  const width = finiteNumber(value.width);
  const height = finiteNumber(value.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined || width <= 0 || height <= 0) {
    return undefined;
  }
  return { x, y, width, height };
}

function mapDeliveryMode(out: Record<string, unknown>, args: Record<string, unknown>): void {
  if (typeof args.delivery_mode === "string" && DELIVERY_MODES.has(args.delivery_mode)) {
    out.delivery_mode = args.delivery_mode;
  }
}

function mapListWindowsArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    on_screen_only: typeof args.on_screen_only === "boolean" ? args.on_screen_only : true,
  };
  const app = nonEmptyString(args.app);
  if (app) out.app = app;
  const pid = finiteNumber(args.pid);
  if (pid !== undefined) out.pid = Math.round(pid);
  return out;
}

function mapScreenshotArgs(args: Record<string, unknown>): Record<string, unknown> {
  const rawCap = finiteNumber(args.max_image_dimension);
  const cap = rawCap !== undefined ? Math.max(0, Math.round(rawCap)) : 1366;
  const out: Record<string, unknown> = {
    screenshot_format: "png",
    max_image_dimension: cap,
  };
  const region = mapRegion(args.region);
  if (region) out.region = region;
  return out;
}

function mapWindowStateArgs(args: Record<string, unknown>): Record<string, unknown> {
  const target = normalizeTarget(args.target, { windowOnly: true, requireWindowId: true });
  const rawDepth = finiteNumber(args.max_depth);
  const rawElements = finiteNumber(args.max_elements);
  const out: Record<string, unknown> = {
    pid: target.pid,
    window_id: target.window_id,
    max_depth: rawDepth !== undefined ? Math.min(25, Math.max(1, Math.round(rawDepth))) : 12,
    max_elements:
      rawElements !== undefined ? Math.min(500, Math.max(1, Math.round(rawElements))) : 200,
    include_screenshot:
      typeof args.include_screenshot === "boolean" ? args.include_screenshot : true,
    include_accessibility_tree:
      typeof args.include_accessibility_tree === "boolean"
        ? args.include_accessibility_tree
        : true,
    screenshot_format: "png",
  };
  const query = nonEmptyString(args.query);
  if (query) out.query = query;
  const since = nonEmptyString(args.since);
  if (since) out.since = since;
  return out;
}

function mapLaunchAppArgs(args: Record<string, unknown>): Record<string, unknown> {
  const name = nonEmptyString(args.name);
  const exePath = nonEmptyString(args.path);
  const aumid = nonEmptyString(args.aumid);
  if (!name && !exePath && !aumid) {
    throw new Error("computer_launch_app 要求 name、path、aumid 至少提供一个非空值。");
  }
  const out: Record<string, unknown> = {
    start_minimized: args.start_minimized === true,
  };
  if (name) out.name = name;
  if (exePath) out.path = exePath;
  if (aumid) out.aumid = aumid;
  return out;
}

function mapBringToFrontArgs(args: Record<string, unknown>): Record<string, unknown> {
  const target = normalizeTarget(args.target, { windowOnly: true });
  return {
    pid: target.pid,
    ...(target.window_id !== undefined ? { window_id: target.window_id } : {}),
  };
}

function mapClickArgs(args: Record<string, unknown>, options: MapOptions): Record<string, unknown> {
  const elementToken = nonEmptyString(args.element_token);
  const x = finiteNumber(args.x);
  const y = finiteNumber(args.y);
  if (!elementToken && (x === undefined || y === undefined)) {
    throw new Error("computer_click 需要 element_token，或同时提供数字坐标 x 与 y。");
  }
  const out: Record<string, unknown> = {};
  if (elementToken) {
    out.element_token = elementToken;
  } else {
    out.x = x;
    out.y = y;
  }
  if (args.target !== undefined) {
    out.target = normalizeTarget(args.target);
  } else if (!elementToken && !options.forBatch) {
    out.target = { kind: "desktop", display_id: "primary" };
  }
  out.button = typeof args.button === "string" && BUTTONS.has(args.button) ? args.button : "left";
  out.count = integerInRange(args.count, 1, 3) ?? 1;
  const modifiers = stringArray(args.modifiers);
  if (modifiers) out.modifier = modifiers;
  const captureId = nonEmptyString(args.capture_id);
  if (captureId) out.capture_id = captureId;
  const coordinateSpace = mapCoordinateSpace(args.coordinate_space);
  if (coordinateSpace) out.coordinate_space = coordinateSpace;
  mapDeliveryMode(out, args);
  return out;
}

function mapTypeTextArgs(args: Record<string, unknown>, options: MapOptions): Record<string, unknown> {
  if (typeof args.text !== "string") {
    throw new Error("参数 text 必须是字符串。");
  }
  const out: Record<string, unknown> = {
    text: args.text,
    literal: typeof args.literal === "boolean" ? args.literal : true,
  };
  const elementToken = nonEmptyString(args.element_token);
  if (elementToken) out.element_token = elementToken;
  if (args.target !== undefined) {
    out.target = normalizeTarget(args.target);
  }
  const x = finiteNumber(args.x);
  const y = finiteNumber(args.y);
  if (x !== undefined && y !== undefined) {
    out.x = x;
    out.y = y;
    if (!out.target && !options.forBatch) {
      out.target = { kind: "desktop", display_id: "primary" };
    }
  }
  mapDeliveryMode(out, args);
  return out;
}

function mapPressKeyArgs(args: Record<string, unknown>, _options: MapOptions): Record<string, unknown> {
  const key = nonEmptyString(args.key);
  if (!key) {
    throw new Error("参数 key 必须是非空字符串。");
  }
  const out: Record<string, unknown> = { key };
  const modifiers = stringArray(args.modifiers);
  if (modifiers) out.modifiers = modifiers;
  const elementToken = nonEmptyString(args.element_token);
  if (elementToken) out.element_token = elementToken;
  if (args.target !== undefined) {
    out.target = normalizeTarget(args.target);
  }
  mapDeliveryMode(out, args);
  return out;
}

function mapSetValueArgs(args: Record<string, unknown>, _options: MapOptions): Record<string, unknown> {
  const elementToken = nonEmptyString(args.element_token);
  if (!elementToken) {
    throw new Error("computer_set_value 必须提供有效的 element_token。");
  }
  if (typeof args.value !== "string") {
    throw new Error("参数 value 必须是字符串。");
  }
  return { element_token: elementToken, value: args.value };
}

function mapScrollArgs(args: Record<string, unknown>, options: MapOptions): Record<string, unknown> {
  if (typeof args.direction !== "string" || !SCROLL_DIRECTIONS.has(args.direction)) {
    throw new Error("参数 direction 必须是 up / down / left / right 之一。");
  }
  const elementToken = nonEmptyString(args.element_token);
  if (!elementToken && args.target === undefined && !options.forBatch) {
    throw new Error('computer_scroll 必须提供 element_token 或 target（桌面滚动传 {kind:"desktop",display_id:"primary"}）。');
  }
  const out: Record<string, unknown> = { direction: args.direction };
  const amount = finiteNumber(args.amount);
  if (amount !== undefined) out.amount = Math.round(amount);
  if (args.by === "line" || args.by === "page") out.by = args.by;
  if (elementToken) out.element_token = elementToken;
  if (args.target !== undefined) out.target = normalizeTarget(args.target);
  const x = finiteNumber(args.x);
  const y = finiteNumber(args.y);
  if (x !== undefined && y !== undefined) {
    out.x = x;
    out.y = y;
  }
  mapDeliveryMode(out, args);
  return out;
}

function mapDragArgs(args: Record<string, unknown>, options: MapOptions): Record<string, unknown> {
  const fromX = finiteNumber(args.from_x);
  const fromY = finiteNumber(args.from_y);
  const toX = finiteNumber(args.to_x);
  const toY = finiteNumber(args.to_y);
  if (fromX === undefined || fromY === undefined || toX === undefined || toY === undefined) {
    throw new Error("computer_drag 必须提供数字坐标 from_x、from_y、to_x、to_y。");
  }
  const out: Record<string, unknown> = {
    from_x: fromX,
    from_y: fromY,
    to_x: toX,
    to_y: toY,
  };
  if (args.target !== undefined) {
    out.target = normalizeTarget(args.target);
  } else if (!options.forBatch) {
    out.target = { kind: "desktop", display_id: "primary" };
  }
  const durationMs = finiteNumber(args.duration_ms);
  if (durationMs !== undefined && durationMs >= 0) out.duration_ms = Math.round(durationMs);
  const modifiers = stringArray(args.modifiers);
  if (modifiers) out.modifier = modifiers;
  return out;
}

function mapHoverArgs(args: Record<string, unknown>, options: MapOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const elementToken = nonEmptyString(args.element_token);
  if (elementToken) out.element_token = elementToken;
  const x = finiteNumber(args.x);
  const y = finiteNumber(args.y);
  if (x !== undefined && y !== undefined) {
    out.x = x;
    out.y = y;
    if (args.target === undefined && !options.forBatch) {
      out.target = { kind: "desktop", display_id: "primary" };
    }
  }
  if (args.target !== undefined) out.target = normalizeTarget(args.target);
  const captureId = nonEmptyString(args.capture_id);
  if (captureId) out.capture_id = captureId;
  const coordinateSpace = mapCoordinateSpace(args.coordinate_space);
  if (coordinateSpace) out.coordinate_space = coordinateSpace;
  mapDeliveryMode(out, args);
  return out;
}

function mapBatchActionArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  switch (tool) {
    case "click":
      return mapClickArgs(args, { forBatch: true });
    case "type_text":
      return mapTypeTextArgs(args, { forBatch: true });
    case "press_key":
      return mapPressKeyArgs(args, { forBatch: true });
    case "set_value":
      return mapSetValueArgs(args, { forBatch: true });
    case "scroll":
      return mapScrollArgs(args, { forBatch: true });
    case "drag":
      return mapDragArgs(args, { forBatch: true });
    case "hover":
      return mapHoverArgs(args, { forBatch: true });
    default:
      throw new Error(`run_steps 不支持的工具：${tool}`);
  }
}

function mapRunStepsArgs(args: Record<string, unknown>): {
  args: Record<string, unknown>;
  atomicUnits: number;
} {
  if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > 8) {
    throw new Error("computer_run_steps 的 steps 必须是长度为 1–8 的数组。");
  }
  const steps = args.steps.map((step, index) => {
    if (!isRecord(step) || typeof step.tool !== "string" || !BATCH_TOOL_NAMES.has(step.tool)) {
      throw new Error(`run_steps 第 ${index + 1} 步 tool 不在允许的动作枚举内。`);
    }
    const rawArgs = isRecord(step.args) ? step.args : {};
    return { tool: step.tool, args: mapBatchActionArgs(step.tool, rawArgs) };
  });
  return {
    args: {
      steps,
      observe: {
        include_screenshot: args.include_screenshot !== false,
        max_elements: 150,
      },
    },
    atomicUnits: steps.length,
  };
}

/** 将对外统一参数映射为上游 Cua 0.88.0 工具参数（白名单构造，剔除一切高危/调试字段） */
export function mapComputerToolArgs(
  exposedName: string,
  args: Record<string, unknown>,
): { upstreamTool: string; args: Record<string, unknown>; atomicUnits: number } {
  const upstreamTool = UPSTREAM_BY_EXPOSED[exposedName];
  if (!upstreamTool) {
    throw new Error(`未知的电脑工具：${exposedName}`);
  }
  switch (exposedName) {
    case "computer_list_apps":
      return { upstreamTool, args: {}, atomicUnits: 0 };
    case "computer_list_windows":
      return { upstreamTool, args: mapListWindowsArgs(args), atomicUnits: 0 };
    case "computer_screenshot":
      return { upstreamTool, args: mapScreenshotArgs(args), atomicUnits: 0 };
    case "computer_window_state":
      return { upstreamTool, args: mapWindowStateArgs(args), atomicUnits: 0 };
    case "computer_launch_app":
      return { upstreamTool, args: mapLaunchAppArgs(args), atomicUnits: 1 };
    case "computer_bring_to_front":
      return { upstreamTool, args: mapBringToFrontArgs(args), atomicUnits: 1 };
    case "computer_click":
      return { upstreamTool, args: mapClickArgs(args, {}), atomicUnits: 1 };
    case "computer_type_text":
      return { upstreamTool, args: mapTypeTextArgs(args, {}), atomicUnits: 1 };
    case "computer_press_key":
      return { upstreamTool, args: mapPressKeyArgs(args, {}), atomicUnits: 1 };
    case "computer_set_value":
      return { upstreamTool, args: mapSetValueArgs(args, {}), atomicUnits: 1 };
    case "computer_scroll":
      return { upstreamTool, args: mapScrollArgs(args, {}), atomicUnits: 1 };
    case "computer_drag":
      return { upstreamTool, args: mapDragArgs(args, {}), atomicUnits: 1 };
    case "computer_run_steps": {
      const mapped = mapRunStepsArgs(args);
      return { upstreamTool, args: mapped.args, atomicUnits: mapped.atomicUnits };
    }
    default:
      throw new Error(`未知的电脑工具：${exposedName}`);
  }
}

function describeTargetLabel(target: unknown): string {
  if (isRecord(target) && target.kind === "window" && typeof target.pid === "number") {
    return target.window_id !== undefined
      ? `窗口 ${target.window_id}（PID ${target.pid}）`
      : `进程 PID ${target.pid}`;
  }
  return "当前桌面";
}

function approvalSummaryFor(exposedName: string, args: Record<string, unknown>): string {
  const targetLabel = describeTargetLabel(args.target);
  switch (exposedName) {
    case "computer_launch_app":
      return `启动应用 ${String(args.name ?? args.path ?? args.aumid ?? "")}`;
    case "computer_bring_to_front":
      return `将${targetLabel}切到前台`;
    case "computer_click":
      return args.element_token
        ? `点击元素 ${String(args.element_token)}`
        : `在${targetLabel}点击坐标 (${String(args.x)}, ${String(args.y)})`;
    case "computer_type_text": {
      const preview = String(args.text ?? "").slice(0, 30);
      return `输入文本「${preview}${String(args.text ?? "").length > 30 ? "…" : ""}」`;
    }
    case "computer_press_key":
      return `按下按键 ${String(args.key ?? "")}`;
    case "computer_set_value":
      return `设置元素 ${String(args.element_token ?? "")} 的值`;
    case "computer_scroll":
      return `在${targetLabel}滚动（${String(args.direction ?? "")}）`;
    case "computer_drag":
      return `拖拽桌面坐标 (${String(args.from_x)}, ${String(args.from_y)}) → (${String(args.to_x)}, ${String(args.to_y)})`;
    case "computer_run_steps":
      return `顺序执行 ${Array.isArray(args.steps) ? args.steps.length : 0} 个桌面动作`;
    default:
      return `电脑操作 ${exposedName}`;
  }
}

function driverSessionLabel(sessionId: string): string {
  const clean = sessionId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
  return `runfold-${clean || "session"}`;
}

function formatComputerResult(
  raw: Parameters<typeof formatMcpResult>[0],
  options: { isAction: boolean; supportsVision: boolean },
): ToolExecutionResult {
  const formatted = formatMcpResult(raw);
  let content = formatted.content;
  const notes: string[] = [];
  if (!options.supportsVision && formatted.images && formatted.images.length > 0) {
    notes.push(
      "注意：当前模型未启用视觉输入（supportsVision=false），返回的截图不会作为图像进入模型上下文；建议切换支持图片输入的模型，或依赖 UIA 文本树定位元素。",
    );
  }
  if (content.includes("stale_element_token")) {
    notes.push("提示：element_token 已过期（stale_element_token），请重新调用 computer_window_state 获取新 token，不要直接重试点击。");
  }
  if (content.includes("session_ended")) {
    notes.push("提示：驱动侧会话已结束（session_ended），请重新截图或读取窗口状态后再继续，不要重放上一次动作。");
  }
  const unverifiable =
    options.isAction && /"?effect"?\s*[:=]\s*"?unverifiable/.test(content);
  if (unverifiable) {
    notes.push("动作可能已部分生效，结果未确认（effect=unverifiable）。请重新截图检查当前屏幕状态，不要直接重复点击。");
  }
  if (notes.length > 0) {
    content = `${content}\n\n${notes.join("\n")}`;
  }
  return {
    ok: unverifiable ? false : formatted.ok,
    content,
    ...(formatted.images ? { images: formatted.images } : {}),
  };
}

export function createComputerTools(options: ComputerToolsOptions): ToolDefinition[] {
  const { manager, sessionId } = options;
  const supportsVision = options.supportsVision !== false;
  const sessionLabel = driverSessionLabel(sessionId);
  return computerToolSpecs.map((spec) => {
    const readOnly = isComputerObservationSpecName(spec.name);
    return {
      spec,
      permission: getComputerToolPermission(spec.name),
      describeApproval: (args: Record<string, unknown>) => {
        if (readOnly) {
          return { summary: `查看电脑桌面状态（${spec.name}）` };
        }
        const previewJson = JSON.stringify(args ?? {});
        return {
          summary: `电脑操作：${approvalSummaryFor(spec.name, args)}（允许即授予本会话桌面控制权限，后续电脑动作不再询问；可随时停止或撤销）`,
          ...(previewJson.length > 0
            ? { preview: previewJson.length > 800 ? `${previewJson.slice(0, 800)}\n…(参数已截断)` : previewJson }
            : {}),
        };
      },
      execute: async (args, ctx) => {
        const mapped = mapComputerToolArgs(spec.name, args ?? {});
        const upstreamArgs = { ...mapped.args, session: sessionLabel };
        const raw = readOnly
          ? await manager.observe(mapped.upstreamTool, upstreamArgs, {
              sessionId,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            })
          : await manager.performAction(mapped.upstreamTool, upstreamArgs, {
              sessionId,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
              turnKey: ctx.signal ?? sessionId,
              atomicUnits: mapped.atomicUnits,
            });
        return formatComputerResult(raw, { isAction: !readOnly, supportsVision });
      },
    };
  });
}
