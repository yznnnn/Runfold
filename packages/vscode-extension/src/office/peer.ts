import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { OfficeFormat, OfficeProposalInput } from "@runfold/protocol";

/**
 * 扩展宿主侧的 Office headless peer（独立 ESM 产物 dist/office-peer.mjs）。
 * BetterOffice 核心包为 ESM-only 且依赖相对路径 WASM，因此由扩展通过动态 import 加载本模块，
 * 模块内部再按需动态 import @betteroffice/*（随扩展 dist/node_modules 发布）。
 */

export interface OfficePeerOpenOptions {
  path: string;
  format: OfficeFormat;
  data: Uint8Array;
  clientId?: number;
}

export interface OfficePeerOpenResult {
  format: OfficeFormat;
  version: string;
  sessionId?: string;
  /** 完整 Yrs 状态（v1 update），作为 Webview 编辑器的 initialUpdate */
  initialUpdate: Uint8Array;
}

export interface OfficePeerReadOptions {
  sheet?: string;
  range?: string;
  limit?: number;
}

export interface OfficePeerEditResult {
  version: string;
  changed: string[];
  paragraphs?: Array<{ index: number; paraId: string; text: string }>;
}

type SessionRecord =
  | {
      format: "docx";
      path: string;
      yrs: any;
      session: any;
      unsubscribe?: () => void;
    }
  | {
      format: "xlsx";
      path: string;
      handle: any;
      unsubscribe?: () => void;
    }
  | {
      format: "pptx";
      path: string;
      handle: any;
      unsubscribe?: () => void;
    };

const sessions = new Map<string, SessionRecord>();
let xlsxModule: any = null;
let pptxModule: any = null;
let xlsxWasmReady: Promise<void> | null = null;
let pptxWasmReady: Promise<void> | null = null;

function importModule(specifier: string): Promise<any> {
  // 变量说明符：保持运行时动态解析，避免 TypeScript 静态解析未声明的依赖
  return import(specifier);
}

async function loadXlsx(): Promise<any> {
  if (!xlsxModule) {
    xlsxModule = await importModule("@betteroffice/xlsx");
  }
  if (!xlsxWasmReady) {
    xlsxWasmReady = (async () => {
      const wasmPath = fileURLToPath(
        new URL(
          "./node_modules/@betteroffice/xlsx/dist/generated/xlsx_wasm_bg.wasm",
          import.meta.url,
        ),
      );
      await xlsxModule.initWasm(fs.readFileSync(wasmPath));
    })();
  }
  await xlsxWasmReady;
  return xlsxModule;
}

async function loadPptx(): Promise<any> {
  if (!pptxModule) {
    pptxModule = await importModule("@betteroffice/pptx");
  }
  if (!pptxWasmReady) {
    pptxWasmReady = (async () => {
      const wasmPath = fileURLToPath(
        new URL(
          "./node_modules/@betteroffice/pptx/dist/generated/pptx_wasm_bg.wasm",
          import.meta.url,
        ),
      );
      await pptxModule.initWasm(fs.readFileSync(wasmPath));
    })();
  }
  await pptxWasmReady;
  return pptxModule;
}

function parseA1(cell: string): { row: number; col: number } {
  const match = /^([A-Za-z]+)(\d+)$/.exec(cell.trim());
  if (!match) {
    throw new Error(`无法解析单元格地址：${cell}`);
  }
  let col = 0;
  for (const ch of match[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]) - 1, col: col - 1 };
}

function failureMessage(failure: any, fallback: string): string {
  if (!failure) {
    return fallback;
  }
  if (typeof failure === "string") {
    return failure;
  }
  return failure.message ?? failure.code ?? JSON.stringify(failure);
}

export async function openSession(options: OfficePeerOpenOptions): Promise<OfficePeerOpenResult> {
  closeSession(options.path);
  const clientId = options.clientId ?? Math.floor(Math.random() * 0x7fffffff) + 1;
  if (options.format === "docx") {
    const yrs = await importModule("@betteroffice/docx/yrs");
    const session = await yrs.createYrsSession({ clientId });
    session.openDocx(options.data, true);
    const record: SessionRecord = { format: "docx", path: options.path, yrs, session };
    sessions.set(options.path, record);
    const identities = session.paragraphIdentities();
    return {
      format: "docx",
      version: session.version(),
      sessionId: String(identities?.sessionId ?? ""),
      initialUpdate: session.encodeState(),
    };
  }
  if (options.format === "xlsx") {
    const xlsx = await loadXlsx();
    const handle = xlsx.openWorkbook(options.data, { collaborative: true, clientId });
    const record: SessionRecord = { format: "xlsx", path: options.path, handle };
    sessions.set(options.path, record);
    return {
      format: "xlsx",
      version: handle.version(),
      initialUpdate: handle.encodeStateAsUpdate(),
    };
  }
  const pptx = await loadPptx();
  const handle = pptx.openPresentation(options.data, { clientId });
  const record: SessionRecord = { format: "pptx", path: options.path, handle };
  sessions.set(options.path, record);
  return {
    format: "pptx",
    version: handle.version(),
    initialUpdate: handle.encodeStateAsUpdate(),
  };
}

export function closeSession(path: string): void {
  const record = sessions.get(path);
  if (!record) {
    return;
  }
  try {
    record.unsubscribe?.();
  } catch {
    // 忽略取消订阅异常
  }
  try {
    if (record.format === "docx") {
      record.session.dispose?.();
    } else {
      record.handle.dispose?.();
    }
  } catch {
    // 忽略释放异常
  }
  sessions.delete(path);
}

export function getSessionState(path: string): OfficePeerOpenResult {
  const record = sessions.get(path);
  if (!record) {
    throw new Error(`Office 会话未打开：${path}`);
  }
  if (record.format === "docx") {
    const identities = record.session.paragraphIdentities();
    return {
      format: "docx",
      version: record.session.version(),
      sessionId: String(identities?.sessionId ?? ""),
      initialUpdate: record.session.encodeState(),
    };
  }
  return {
    format: record.format,
    version: record.handle.version(),
    initialUpdate: record.handle.encodeStateAsUpdate(),
  };
}

export function readSession(path: string, options: OfficePeerReadOptions = {}): unknown {
  const record = sessions.get(path);
  if (!record) {
    throw new Error(`Office 会话未打开：${path}`);
  }
  if (record.format === "docx") {
    const read = record.session.readParagraphs({ view: "accepted" });
    if (!read.ok) {
      throw new Error(failureMessage(read.failure, "读取文档失败"));
    }
    const limit = options.limit && options.limit > 0 ? options.limit : undefined;
    const paragraphs = (read.paragraphs as any[]).map((paragraph, index) => ({
      index,
      story: paragraph.story,
      paraId: paragraph.paraId,
      text: paragraph.text,
      styleId: paragraph.styleId ?? null,
    }));
    return {
      format: "docx",
      version: read.version,
      paragraphs: limit ? paragraphs.slice(0, limit) : paragraphs,
    };
  }
  if (record.format === "xlsx") {
    const handle = record.handle;
    const catalog = handle.readCells({ ranges: [] });
    if (!catalog.ok) {
      throw new Error(failureMessage(catalog.failure, "读取工作表目录失败"));
    }
    const sheets = (catalog.sheets as any[]).map((sheet, index) => ({
      index,
      sheetId: sheet.sheetId,
      name: sheet.name,
      kind: sheet.kind,
      visibility: sheet.visibility,
    }));
    const targetSheet = options.sheet
      ? sheets.find((sheet) => sheet.name === options.sheet)
      : sheets[0];
    if (!targetSheet) {
      throw new Error(`未找到工作表：${options.sheet}`);
    }
    const range = options.range ?? "A1:H40";
    const read = handle.readCells({
      ranges: [{ sheetId: targetSheet.sheetId, range: { kind: "a1", a1: range } }],
    });
    if (!read.ok) {
      throw new Error(failureMessage(read.failure, "读取单元格失败"));
    }
    const cells: Array<{ a1: string; display: string; input?: string; formula: string | null }> = [];
    for (const block of read.ranges ?? []) {
      for (const row of block.cells ?? []) {
        for (const cell of row ?? []) {
          if (!cell) {
            continue;
          }
          const display = cell.displayText ?? "";
          if (!display && !cell.formula) {
            continue;
          }
          cells.push({
            a1: cell.a1,
            display,
            ...(typeof cell.input === "string" ? { input: cell.input } : {}),
            formula: cell.formula ?? null,
          });
        }
      }
    }
    return {
      format: "xlsx",
      version: catalog.version ?? handle.version(),
      sheets,
      sheet: targetSheet.name,
      range,
      cells,
    };
  }
  const read = record.handle.readContent();
  if (!read.ok) {
    throw new Error(failureMessage(read.failure, "读取演示文稿失败"));
  }
  const slides = (read.slides as any[]).map((slide, index) => ({
    index,
    id: slide.id,
    name: slide.name ?? null,
    hidden: Boolean(slide.hidden),
    shapeCount: (slide.shapes ?? []).length,
  }));
  const stories = (read.stories as any[]).map((story) => ({
    slideId: story.slideId,
    shapeId: story.shapeId,
    storyId: story.storyId,
    text: story.text,
  }));
  return {
    format: "pptx",
    version: read.version,
    slides,
    stories,
  };
}

export interface OfficeXlsxCellValue {
  kind: string;
  value: unknown;
}

/** 读取 XLSX 某个工作表区域内的原始值（按行优先展开），供图表缓存补齐使用 */
export function readXlsxRangeValues(
  path: string,
  sheetName: string,
  range: string,
): Array<OfficeXlsxCellValue | null> {
  const record = sessions.get(path);
  if (!record || record.format !== "xlsx") {
    throw new Error(`XLSX 会话未打开：${path}`);
  }
  const handle = record.handle;
  const catalog = handle.readCells({ ranges: [] });
  if (!catalog.ok) {
    throw new Error(failureMessage(catalog.failure, "读取工作表目录失败"));
  }
  const target = (catalog.sheets as any[]).find((sheet) => sheet.name === sheetName);
  if (!target) {
    throw new Error(`未找到工作表：${sheetName}`);
  }
  const read = handle.readCells({
    ranges: [{ sheetId: target.sheetId, range: { kind: "a1", a1: range } }],
  });
  if (!read.ok) {
    throw new Error(failureMessage(read.failure, "读取图表引用单元格失败"));
  }
  const values: Array<OfficeXlsxCellValue | null> = [];
  for (const block of read.ranges ?? []) {
    for (const row of block.cells ?? []) {
      for (const cell of row ?? []) {
        if (!cell || !cell.value) {
          values.push(null);
          continue;
        }
        values.push({ kind: String(cell.value.kind ?? ""), value: cell.value.value });
      }
    }
  }
  return values;
}

export function editSession(path: string, inputs: OfficeProposalInput[]): OfficePeerEditResult {
  const record = sessions.get(path);
  if (!record) {
    throw new Error(`Office 会话未打开：${path}`);
  }
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("缺少编辑内容");
  }
  if (record.format === "docx") {
    const session = record.session;
    const read = session.readParagraphs({ view: "accepted" });
    if (!read.ok) {
      throw new Error(failureMessage(read.failure, "读取文档段落失败"));
    }
    const paragraphs = read.paragraphs as Array<{
      story: string;
      paraId: string;
      text: string;
    }>;
    const steps: any[] = [];
    for (const input of inputs) {
      const find = input.find ?? "";
      const replace = input.replace ?? input.value ?? "";
      if (find) {
        const candidates =
          typeof input.paragraphIndex === "number"
            ? [paragraphs[input.paragraphIndex]].filter(Boolean)
            : paragraphs;
        const matches: Array<{ paragraph: (typeof paragraphs)[number]; offset: number }> = [];
        for (const paragraph of candidates) {
          let from = 0;
          while (true) {
            const offset = paragraph.text.indexOf(find, from);
            if (offset < 0) {
              break;
            }
            matches.push({ paragraph, offset });
            from = offset + find.length;
            if (input.occurrence !== "all") {
              break;
            }
          }
          if (input.occurrence !== "all" && matches.length > 0) {
            break;
          }
        }
        let selected = matches;
        if (input.occurrence !== "all") {
          const nth = typeof input.occurrence === "number" ? input.occurrence : 1;
          const hit = matches[nth - 1];
          selected = hit ? [hit] : [];
        }
        if (selected.length === 0) {
          throw new Error(`未找到包含「${find}」的段落`);
        }
        for (const { paragraph, offset } of selected) {
          steps.push({
            op: "replaceText",
            target: {
              kind: "range",
              story: paragraph.story,
              start: { paraId: paragraph.paraId, offset },
              end: { paraId: paragraph.paraId, offset: offset + find.length },
              view: "accepted",
            },
            text: replace,
          });
        }
      } else {
        const paragraph =
          typeof input.paragraphIndex === "number"
            ? paragraphs[input.paragraphIndex]
            : paragraphs[paragraphs.length - 1];
        if (!paragraph) {
          throw new Error("文档中没有可编辑的段落");
        }
        steps.push({
          op: "insertText",
          target: { kind: "paragraph", story: paragraph.story, paraId: paragraph.paraId },
          at: "end",
          text: replace,
        });
      }
    }
    const result = session.applyEdits({
      expectVersion: read.version,
      source: "agent",
      steps,
    });
    if (!result.ok) {
      throw new Error(failureMessage(result.failure, "DOCX 编辑失败"));
    }
    const updated = session.readParagraphs({ view: "accepted" });
    return {
      version: session.version(),
      changed: steps.map((_, index) => `step-${index + 1}`),
      paragraphs: updated.ok
        ? (updated.paragraphs as any[]).map((paragraph, index) => ({
            index,
            paraId: paragraph.paraId,
            text: paragraph.text,
          }))
        : undefined,
    };
  }
  if (record.format === "xlsx") {
    const handle = record.handle;
    const catalog = handle.readCells({ ranges: [] });
    if (!catalog.ok) {
      throw new Error(failureMessage(catalog.failure, "读取工作表目录失败"));
    }
    const sheets = (catalog.sheets as any[]).map((sheet, index) => ({
      index,
      sheetId: sheet.sheetId,
      name: sheet.name,
    }));
    const changed: string[] = [];
    for (const input of inputs) {
      const parsed = parseA1(input.cell ?? "A1");
      const sheetIndex = input.sheet
        ? sheets.find((sheet) => sheet.name === input.sheet)?.index
        : 0;
      if (sheetIndex === undefined || sheetIndex < 0) {
        throw new Error(`未找到工作表：${input.sheet}`);
      }
      const value = input.value ?? input.replace ?? "";
      const result = handle.editCell(sheetIndex, parsed.row, parsed.col, value);
      if (result && result.applied === false) {
        throw new Error(failureMessage(result.failure, `写入单元格失败：${input.cell}`));
      }
      changed.push(input.cell ?? "A1");
    }
    return { version: handle.version(), changed };
  }
  const handle = record.handle;
  const steps: any[] = [];
  for (const input of inputs) {
    const find = input.find ?? "";
    if (!find) {
      throw new Error("PPTX 编辑需要提供 find 文本");
    }
    const found = handle.findText({ text: find, limit: 1 });
    if (!found.ok || !found.matches?.length) {
      throw new Error(`未找到文本「${find}」`);
    }
    const range = found.matches[0].range;
    steps.push({
      op: "replaceText",
      target: { kind: "range", ...range },
      text: input.replace ?? input.value ?? "",
    });
  }
  const result = handle.applyEdits({ expectVersion: handle.version(), steps });
  if (!result.ok) {
    throw new Error(failureMessage(result.failure, "PPTX 编辑失败"));
  }
  return {
    version: handle.version(),
    changed: (result.changedStories as string[]) ?? [],
  };
}

export async function saveSession(path: string): Promise<Uint8Array> {
  const record = sessions.get(path);
  if (!record) {
    throw new Error(`Office 会话未打开：${path}`);
  }
  if (record.format === "docx") {
    const saved = await record.yrs.saveYrsDocx(record.session);
    return saved.bytes ?? saved;
  }
  const saved = record.handle.save();
  return saved?.bytes ?? saved;
}

export function startCollab(
  path: string,
  send: (frame: Uint8Array) => void,
): OfficePeerOpenResult {
  const record = sessions.get(path);
  if (!record) {
    throw new Error(`Office 会话未打开：${path}`);
  }
  record.unsubscribe?.();
  if (record.format === "docx") {
    const session = record.session;
    record.unsubscribe = session.onUpdate((update: Uint8Array, origin: string) => {
      if (origin === "local") {
        send(update);
      }
    });
    const identities = session.paragraphIdentities();
    return {
      format: "docx",
      version: session.version(),
      sessionId: String(identities?.sessionId ?? ""),
      initialUpdate: session.encodeState(),
    };
  }
  const handle = record.handle;
  if (record.format === "pptx") {
    try {
      handle.setCollaborative?.();
    } catch {
      // 已处于协同模式或该版本无需显式切换
    }
  }
  record.unsubscribe = handle.onUpdate((update: Uint8Array, origin: string) => {
    if (origin === "local") {
      send(update);
    }
  });
  return {
    format: record.format,
    version: handle.version(),
    initialUpdate: handle.encodeStateAsUpdate(),
  };
}

export function stopCollab(path: string): void {
  const record = sessions.get(path);
  if (!record) {
    return;
  }
  try {
    record.unsubscribe?.();
  } catch {
    // 忽略
  }
  record.unsubscribe = undefined;
}

export async function applyRemoteUpdate(path: string, update: Uint8Array): Promise<void> {
  const record = sessions.get(path);
  if (!record) {
    throw new Error(`Office 会话未打开：${path}`);
  }
  if (record.format === "docx") {
    await record.session.applyUpdate(update);
    return;
  }
  await record.handle.applyUpdate(update);
}
