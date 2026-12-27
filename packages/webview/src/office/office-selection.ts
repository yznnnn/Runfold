import { definePptxPlugin, type PptxPlugin } from "@betteroffice/pptx-react";
import { defineXlsxPlugin, type XlsxPlugin } from "@betteroffice/xlsx-react";

export type ActiveOfficeSelection =
  | {
      format: "xlsx";
      sheetId: string;
      sheetIndex: number;
      /** A1 区域，如 E8:G10 或单格 B2 */
      range: string;
    }
  | {
      format: "pptx";
      slideId: string;
      /** 1-based 幻灯片页码 */
      slide: number;
      target: "slide" | "shape" | "text";
      shapeId?: string;
      storyId?: string;
      anchor?: number;
      focus?: number;
    };

let activeSelection: ActiveOfficeSelection | null = null;
const listeners = new Set<() => void>();

export function getActiveSelection(): ActiveOfficeSelection | null {
  return activeSelection;
}

export function subscribeActiveSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 打开新文档或切换格式时清空旧的选区状态 */
export function resetActiveSelection(): void {
  publishSelection(null);
}

function publishSelection(next: ActiveOfficeSelection | null): void {
  if (JSON.stringify(activeSelection) === JSON.stringify(next)) {
    return;
  }
  activeSelection = next;
  for (const listener of [...listeners]) {
    listener();
  }
}

function columnName(col: number): string {
  let name = "";
  let value = col + 1;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function cellReference(row: number, col: number): string {
  return `${columnName(col)}${row + 1}`;
}

function rangeFromCells(
  anchor: { row: number; col: number },
  focus: { row: number; col: number },
): string {
  const startRow = Math.min(anchor.row, focus.row);
  const endRow = Math.max(anchor.row, focus.row);
  const startCol = Math.min(anchor.col, focus.col);
  const endCol = Math.max(anchor.col, focus.col);
  const start = cellReference(startRow, startCol);
  const end = cellReference(endRow, endCol);
  return start === end ? start : `${start}:${end}`;
}

interface XlsxSelectionLike {
  sheetId: string;
  sheetIndex: number;
  cells: {
    anchor: { row: number; col: number };
    focus: { row: number; col: number };
  } | null;
}

function updateXlsxSelection(selection: XlsxSelectionLike | null): void {
  if (!selection || !selection.cells) {
    if (activeSelection?.format === "xlsx") {
      publishSelection(null);
    }
    return;
  }
  publishSelection({
    format: "xlsx",
    sheetId: selection.sheetId,
    sheetIndex: selection.sheetIndex,
    range: rangeFromCells(selection.cells.anchor, selection.cells.focus),
  });
}

interface PptxSelectionLike {
  slideId: string;
  slide: number;
  target:
    | { kind: "slide" }
    | { kind: "shape"; shapeId: string }
    | {
        kind: "text";
        shapeId: string;
        storyId: string;
        anchor: number;
        focus: number;
      };
}

function updatePptxSelection(selection: PptxSelectionLike | null): void {
  if (!selection) {
    if (activeSelection?.format === "pptx") {
      publishSelection(null);
    }
    return;
  }
  const target = selection.target;
  if (target.kind === "text") {
    publishSelection({
      format: "pptx",
      slideId: selection.slideId,
      slide: selection.slide,
      target: "text",
      shapeId: target.shapeId,
      storyId: target.storyId,
      anchor: target.anchor,
      focus: target.focus,
    });
    return;
  }
  if (target.kind === "shape") {
    publishSelection({
      format: "pptx",
      slideId: selection.slideId,
      slide: selection.slide,
      target: "shape",
      shapeId: target.shapeId,
    });
    return;
  }
  publishSelection({
    format: "pptx",
    slideId: selection.slideId,
    slide: selection.slide,
    target: "slide",
  });
}

interface XlsxRevealRequest {
  sheetId: string;
  selection: {
    anchor: { row: number; col: number };
    focus: { row: number; col: number };
  };
}

let pendingXlsxReveal: XlsxRevealRequest | null = null;
let pendingXlsxPoint: { clientX: number; clientY: number } | null = null;

function columnIndex(letters: string): number {
  let index = 0;
  for (const ch of letters.toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index - 1;
}

/** 解析 A1 区域为引擎选区坐标（零基行列） */
export function parseA1Range(range: string): XlsxRevealRequest["selection"] | null {
  const match = /^([A-Za-z]{1,3})([1-9]\d*)(?::([A-Za-z]{1,3})([1-9]\d*))?$/.exec(range.trim());
  if (!match) {
    return null;
  }
  const startCol = columnIndex(match[1]!);
  const startRow = Number(match[2]) - 1;
  const endCol = match[3] ? columnIndex(match[3]) : startCol;
  const endRow = match[4] ? Number(match[4]) - 1 : startRow;
  return {
    anchor: { row: Math.min(startRow, endRow), col: Math.min(startCol, endCol) },
    focus: { row: Math.max(startRow, endRow), col: Math.max(startCol, endCol) },
  };
}

const xlsxSelectionPlugin: XlsxPlugin = defineXlsxPlugin<Record<string, never>>({
  id: "runfold-selection",
  createState: () => ({}),
  initialize(context) {
    updateXlsxSelection(context.snapshot.selection as unknown as XlsxSelectionLike | null);
  },
  onEvent(context, event) {
    if (event.type === "selection-change") {
      updateXlsxSelection(event.selection as unknown as XlsxSelectionLike | null);
    } else if (event.type === "load" || event.type === "document-change") {
      updateXlsxSelection(context.snapshot.selection as unknown as XlsxSelectionLike | null);
    }
  },
  commands: [
    {
      id: "reveal",
      label: "定位原选区",
      mutatesDocument: false,
      async execute(context) {
        const request = pendingXlsxReveal;
        pendingXlsxReveal = null;
        if (!request) {
          return { ok: true, status: "noop" as const };
        }
        const result = await context.navigation.selectCells(request as never, {
          expectVersion: context.snapshot.version,
          focus: true,
        });
        if (result.ok) {
          return { ok: true, status: "executed" as const };
        }
        return { ok: false, failure: result.failure };
      },
    },
    {
      id: "select-at-point",
      label: "选中指针所在单元格",
      mutatesDocument: false,
      async execute(context) {
        const request = pendingXlsxPoint;
        pendingXlsxPoint = null;
        if (!request) {
          return { ok: true, status: "noop" as const };
        }
        const hit = context.geometry?.getPositionAtPoint?.(request.clientX, request.clientY) ?? null;
        if (!hit) {
          return { ok: true, status: "noop" as const };
        }
        const current = context.snapshot.selection as unknown as XlsxSelectionLike | null;
        if (current?.cells && current.sheetId === hit.sheetId) {
          const anchor = current.cells.anchor;
          const focus = current.cells.focus;
          const rowMin = Math.min(anchor.row, focus.row);
          const rowMax = Math.max(anchor.row, focus.row);
          const colMin = Math.min(anchor.col, focus.col);
          const colMax = Math.max(anchor.col, focus.col);
          if (
            hit.row >= rowMin &&
            hit.row <= rowMax &&
            hit.col >= colMin &&
            hit.col <= colMax
          ) {
            // 右键点在当前选区内时保持多格选区，与表格软件行为一致
            return { ok: true, status: "executed" as const };
          }
        }
        const result = await context.navigation.selectCells(
          {
            sheetId: hit.sheetId,
            selection: {
              anchor: { row: hit.row, col: hit.col },
              focus: { row: hit.row, col: hit.col },
            },
          },
          { expectVersion: context.snapshot.version, focus: true },
        );
        if (result.ok) {
          return { ok: true, status: "executed" as const };
        }
        return { ok: false, failure: result.failure };
      },
    },
  ],
});

/** 通过 XLSX 插件导航定位并选中单元格区域 */
export async function revealXlsxSelection(
  api: unknown,
  sheetId: string,
  range: string,
): Promise<boolean> {
  const selection = parseA1Range(range);
  const commands = (
    api as { commands?: { execute?: (id: string, args: null) => Promise<unknown> } } | null
  )?.commands;
  if (!selection || !commands?.execute) {
    return false;
  }
  pendingXlsxReveal = { sheetId, selection };
  try {
    const result = await commands.execute("plugin:runfold-selection/reveal", null);
    return Boolean(result && (result as { ok?: boolean }).ok);
  } catch {
    return false;
  } finally {
    pendingXlsxReveal = null;
  }
}

type PptxRevealRequest =
  | { kind: "slide"; slideId: string }
  | { kind: "shape"; slideId: string; shapeId: string }
  | {
      kind: "text";
      slideId: string;
      shapeId: string;
      storyId: string;
      anchor: number;
      focus: number;
    };

/** 通过官方插件几何命中测试，把选区移动到右键点击的单元格；点在当前选区内时保持选区 */
export async function selectXlsxCellAtPoint(
  api: unknown,
  clientX: number,
  clientY: number,
): Promise<boolean> {
  const commands = (
    api as { commands?: { execute?: (id: string, args: null) => Promise<unknown> } } | null
  )?.commands;
  if (!commands?.execute) {
    return false;
  }
  pendingXlsxPoint = { clientX, clientY };
  try {
    const result = await commands.execute("plugin:runfold-selection/select-at-point", null);
    return Boolean(result && (result as { ok?: boolean }).ok);
  } catch {
    return false;
  } finally {
    pendingXlsxPoint = null;
  }
}

let pendingPptxReveal: PptxRevealRequest | null = null;
let pendingPptxPoint: { clientX: number; clientY: number } | null = null;
/** 插件命中测试是否找到了文本/形状（独立于底座是否接受选区变更） */
let pendingPptxPointHit = false;

const pptxSelectionPlugin: PptxPlugin = definePptxPlugin<Record<string, never>>({
  id: "runfold-selection",
  createState: () => ({}),
  initialize(context) {
    updatePptxSelection(context.snapshot.selection as unknown as PptxSelectionLike | null);
  },
  onEvent(context, event) {
    if (event.type === "selection-change") {
      updatePptxSelection(event.selection as unknown as PptxSelectionLike | null);
    } else if (event.type === "load" || event.type === "document-change") {
      updatePptxSelection(context.snapshot.selection as unknown as PptxSelectionLike | null);
    }
  },
  commands: [
    {
      id: "reveal",
      label: "定位原选区",
      mutatesDocument: false,
      async execute(context) {
        const request = pendingPptxReveal;
        pendingPptxReveal = null;
        if (!request) {
          return { ok: true, status: "noop" as const };
        }
        const options = { expectVersion: context.snapshot.version, focus: true };
        const result =
          request.kind === "slide"
            ? await context.navigation.goToSlide({ slideId: request.slideId }, options)
            : request.kind === "shape"
              ? await context.navigation.selectShape(
                  { slideId: request.slideId, shapeId: request.shapeId },
                  options,
                )
              : await context.navigation.selectText(
                  {
                    slideId: request.slideId,
                    shapeId: request.shapeId,
                    storyId: request.storyId,
                    anchor: request.anchor,
                    focus: request.focus,
                  },
                  options,
                );
        if (result.ok) {
          return { ok: true, status: "executed" as const };
        }
        return { ok: false, failure: result.failure };
      },
    },
    {
      id: "select-at-point",
      label: "选中指针所在元素",
      mutatesDocument: false,
      async execute(context) {
        const request = pendingPptxPoint;
        pendingPptxPoint = null;
        pendingPptxPointHit = false;
        if (!request) {
          return { ok: true, status: "noop" as const };
        }
        const hit = context.geometry?.getPositionAtPoint(request.clientX, request.clientY) ?? null;
        if (!hit) {
          return { ok: true, status: "noop" as const };
        }
        pendingPptxPointHit = true;
        const current = context.snapshot.selection as unknown as PptxSelectionLike | null;
        const options = { expectVersion: context.snapshot.version, focus: true };
        if (hit.kind === "text") {
          if (
            current &&
            current.slideId === hit.slideId &&
            current.target.kind === "text" &&
            current.target.shapeId === hit.shapeId &&
            current.target.storyId === hit.storyId
          ) {
            const low = Math.min(current.target.anchor, current.target.focus);
            const high = Math.max(current.target.anchor, current.target.focus);
            if (current.target.anchor !== current.target.focus && hit.position >= low && hit.position <= high) {
              // 右键点在已有文本选区内时保留原选区
              return { ok: true, status: "executed" as const };
            }
          }
          const result = await context.navigation.selectText(
            {
              slideId: hit.slideId,
              shapeId: hit.shapeId,
              storyId: hit.storyId,
              anchor: hit.position,
              focus: hit.position,
            },
            options,
          );
          if (result.ok) {
            return { ok: true, status: "executed" as const };
          }
          return { ok: false, failure: result.failure };
        }
        if (
          current &&
          current.slideId === hit.slideId &&
          current.target.kind === "shape" &&
          current.target.shapeId === hit.shapeId
        ) {
          return { ok: true, status: "executed" as const };
        }
        const result = await context.navigation.selectShape(
          { slideId: hit.slideId, shapeId: hit.shapeId },
          options,
        );
        if (result.ok) {
          return { ok: true, status: "executed" as const };
        }
        return { ok: false, failure: result.failure };
      },
    },
  ],
});

/** 通过官方插件几何命中测试，把选区移动到右键点击的文本或形状 */
export async function selectPptxElementAtPoint(
  api: unknown,
  clientX: number,
  clientY: number,
): Promise<boolean> {
  const commands = (
    api as { commands?: { execute?: (id: string, args: null) => Promise<unknown> } } | null
  )?.commands;
  if (!commands?.execute) {
    return false;
  }
  pendingPptxPoint = { clientX, clientY };
  pendingPptxPointHit = false;
  try {
    await commands.execute("plugin:runfold-selection/select-at-point", null);
    return pendingPptxPointHit;
  } catch {
    return false;
  } finally {
    pendingPptxPoint = null;
    pendingPptxPointHit = false;
  }
}

export interface PptxRevealTarget {
  slide: number;
  target?: "slide" | "shape" | "text";
  slideId?: string;
  shapeId?: string;
  storyId?: string;
  anchor?: number;
  focus?: number;
}

/** 通过 PPTX 插件导航定位并选中幻灯片元素；缺少会话内 ID 时返回 false 由调用方兜底 */
export async function revealPptxSelection(
  api: unknown,
  target: PptxRevealTarget,
): Promise<boolean> {
  const commands = (
    api as { commands?: { execute?: (id: string, args: null) => Promise<unknown> } } | null
  )?.commands;
  if (!target.slideId || !commands?.execute) {
    return false;
  }
  if (
    target.target === "text" &&
    target.shapeId &&
    target.storyId &&
    typeof target.anchor === "number" &&
    typeof target.focus === "number"
  ) {
    pendingPptxReveal = {
      kind: "text",
      slideId: target.slideId,
      shapeId: target.shapeId,
      storyId: target.storyId,
      anchor: target.anchor,
      focus: target.focus,
    };
  } else if (target.target === "shape" && target.shapeId) {
    pendingPptxReveal = {
      kind: "shape",
      slideId: target.slideId,
      shapeId: target.shapeId,
    };
  } else {
    pendingPptxReveal = { kind: "slide", slideId: target.slideId };
  }
  try {
    const result = await commands.execute("plugin:runfold-selection/reveal", null);
    return Boolean(result && (result as { ok?: boolean }).ok);
  } catch {
    return false;
  } finally {
    pendingPptxReveal = null;
  }
}

export const XLSX_SELECTION_PLUGINS: readonly XlsxPlugin[] = [xlsxSelectionPlugin];
export const PPTX_SELECTION_PLUGINS: readonly PptxPlugin[] = [pptxSelectionPlugin];
