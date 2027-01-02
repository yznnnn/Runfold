import type { OfficeFormat } from "@runfold/protocol";
import { readCommandState, type CommandStateLike, type CommandStore } from "../office-engine/commands";

export type MenuIconId =
  | "message-plus"
  | "trash"
  | "layers"
  | "table"
  | "scissors"
  | "copy"
  | "paste"
  | "clipboard-type"
  | "eraser"
  | "hash"
  | "sticky-note"
  | "check-square";

export type MenuAction =
  | { kind: "command"; command: string; args: unknown }
  | { kind: "add-selection" }
  | { kind: "delete-selection" }
  | { kind: "begin-comment" };

export interface SubmenuItemSpec {
  id: string;
  label: string;
  disabled: boolean;
  action: MenuAction;
}

export type MenuEntrySpec =
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      label: string;
      icon: MenuIconId;
      disabled: boolean;
      keepOpen?: boolean;
      action: MenuAction;
    }
  | {
      kind: "submenu";
      id: string;
      label: string;
      icon: MenuIconId;
      disabled: boolean;
      children: SubmenuItemSpec[];
    };

const DOCX_TABLE_ACTIONS: ReadonlyArray<{ action: string; label: string }> = [
  { action: "addRowAbove", label: "在上方插入行" },
  { action: "addRowBelow", label: "在下方插入行" },
  { action: "addColumnLeft", label: "在左侧插入列" },
  { action: "addColumnRight", label: "在右侧插入列" },
  { action: "deleteRow", label: "删除行" },
  { action: "deleteColumn", label: "删除列" },
  { action: "mergeCells", label: "合并单元格" },
  { action: "splitCell", label: "拆分单元格" },
  { action: "deleteTable", label: "删除表格" },
];

const XLSX_NUMBER_FORMATS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "automatic", label: "常规" },
  { value: "number", label: "数值" },
  { value: "percent", label: "百分比" },
  { value: "currency", label: "货币" },
  { value: "date", label: "日期" },
  { value: "time", label: "时间" },
  { value: "plainText", label: "文本" },
];

const PPTX_TABLE_ACTIONS: ReadonlyArray<{
  id: string;
  label: string;
  command: "tableInsert" | "tableDelete";
  args: Record<string, string>;
}> = [
  { id: "table-row-before", label: "在上方插入行", command: "tableInsert", args: { kind: "row", position: "before" } },
  { id: "table-row-after", label: "在下方插入行", command: "tableInsert", args: { kind: "row", position: "after" } },
  { id: "table-col-before", label: "在左侧插入列", command: "tableInsert", args: { kind: "column", position: "before" } },
  { id: "table-col-after", label: "在右侧插入列", command: "tableInsert", args: { kind: "column", position: "after" } },
  { id: "table-delete-row", label: "删除行", command: "tableDelete", args: { kind: "row" } },
  { id: "table-delete-col", label: "删除列", command: "tableDelete", args: { kind: "column" } },
  { id: "table-delete-table", label: "删除表格", command: "tableDelete", args: { kind: "table" } },
];

const PPTX_Z_ORDER: ReadonlyArray<{ value: string; label: string }> = [
  { value: "front", label: "置于顶层" },
  { value: "forward", label: "上移一层" },
  { value: "backward", label: "下移一层" },
  { value: "back", label: "置于底层" },
];

export interface BuildContextMenuInput {
  format: OfficeFormat;
  canAddSelection: boolean;
  pptxShapeSelected: boolean;
  pptxTextSelected: boolean;
  pptxHasTextRange: boolean;
  commandStore: CommandStore | null;
}

/** 纯数据构建右键菜单项：只依赖注入的命令状态，可在 Node 中直接测试禁用规则与分支 */
export function buildContextMenuEntries(input: BuildContextMenuInput): MenuEntrySpec[] {
  const {
    format,
    canAddSelection,
    pptxShapeSelected,
    pptxTextSelected,
    pptxHasTextRange,
    commandStore,
  } = input;
  const getState = (id: string, args?: unknown): CommandStateLike | undefined =>
    readCommandState(commandStore, id, args);
  const disabledFor = (id: string) => getState(id)?.enabled === false;
  /** 高级命令需要引擎明确报告 enabled 才视为可用，避免未知状态时误展示为可点击 */
  const advancedDisabled = (id: string, args: unknown) => getState(id, args)?.enabled !== true;

  const list: MenuEntrySpec[] = [];
  const buildSubmenu = (
    id: string,
    label: string,
    icon: MenuIconId,
    children: SubmenuItemSpec[],
  ): MenuEntrySpec => ({
    kind: "submenu",
    id,
    label,
    icon,
    disabled: children.length === 0 || children.every((item) => item.disabled),
    children,
  });
  const commandAction = (command: string, args: unknown = null): MenuAction => ({
    kind: "command",
    command,
    args,
  });

  list.push({
    kind: "item",
    id: "add-to-chat",
    label: "添加到对话",
    icon: "message-plus",
    disabled: !canAddSelection,
    action: { kind: "add-selection" },
  });
  list.push({ kind: "separator", id: "sep-add" });

  if (format === "pptx" && pptxShapeSelected) {
    list.push({
      kind: "item",
      id: "delete-object",
      label: "删除对象",
      icon: "trash",
      disabled: disabledFor("deleteObject"),
      action: commandAction("deleteObject"),
    });
    const zItems: SubmenuItemSpec[] = PPTX_Z_ORDER.map((item) => ({
      id: `zorder-${item.value}`,
      label: item.label,
      disabled: advancedDisabled("zOrder", { value: item.value }),
      action: commandAction("zOrder", { value: item.value }),
    }));
    if (zItems.some((item) => !item.disabled) || pptxShapeSelected) {
      list.push(buildSubmenu("zorder", "层级", "layers", zItems));
    }
    const tableItems: SubmenuItemSpec[] = PPTX_TABLE_ACTIONS.map((item) => ({
      id: item.id,
      label: item.label,
      disabled: advancedDisabled(item.command, item.args),
      action: commandAction(item.command, item.args),
    }));
    if (tableItems.some((item) => !item.disabled)) {
      list.push(buildSubmenu("pptx-table", "表格", "table", tableItems));
    }
    return list;
  }

  // 引擎的命令状态未区分选区是否为空，剪贴板相关项按当前选区/光标自行判定
  const cutCopyDisabled =
    format === "docx"
      ? !canAddSelection
      : format === "pptx"
        ? !pptxHasTextRange
        : disabledFor("cut");
  const copyDisabled = format === "docx" ? !canAddSelection : cutCopyDisabled;
  const pasteDisabled =
    format === "pptx" ? !pptxTextSelected : format === "xlsx" ? disabledFor("paste") : false;
  const plainPasteDisabled =
    format === "pptx"
      ? !pptxTextSelected
      : format === "xlsx"
        ? disabledFor("pastePlainText")
        : false;

  list.push({
    kind: "item",
    id: "cut",
    label: "剪切",
    icon: "scissors",
    disabled: cutCopyDisabled,
    action: commandAction("cut"),
  });
  list.push({
    kind: "item",
    id: "copy",
    label: "复制",
    icon: "copy",
    disabled: copyDisabled,
    action: commandAction("copy"),
  });
  list.push({
    kind: "item",
    id: "paste",
    label: "粘贴",
    icon: "paste",
    disabled: pasteDisabled,
    action: commandAction("paste"),
  });
  const plainPasteId = format === "xlsx" ? "pastePlainText" : "pasteAsPlainText";
  list.push({
    kind: "item",
    id: "paste-plain",
    label: "仅粘贴为纯文本",
    icon: "clipboard-type",
    disabled: plainPasteDisabled,
    action: commandAction(plainPasteId),
  });

  if (format === "xlsx") {
    list.push({ kind: "separator", id: "sep-edit-end" });
    list.push({
      kind: "item",
      id: "clear-contents",
      label: "清除内容",
      icon: "eraser",
      disabled: disabledFor("clearContents"),
      action: commandAction("clearContents"),
    });
    list.push({ kind: "separator", id: "sep-xlsx-structure" });
    list.push({
      kind: "item",
      id: "insert-row-above",
      label: "在上方插入行",
      icon: "table",
      disabled: advancedDisabled("insertRows", { position: "above" }),
      action: commandAction("insertRows", { position: "above" }),
    });
    list.push({
      kind: "item",
      id: "insert-row-below",
      label: "在下方插入行",
      icon: "table",
      disabled: advancedDisabled("insertRows", { position: "below" }),
      action: commandAction("insertRows", { position: "below" }),
    });
    list.push({
      kind: "item",
      id: "insert-col-left",
      label: "在左侧插入列",
      icon: "table",
      disabled: advancedDisabled("insertColumns", { position: "left" }),
      action: commandAction("insertColumns", { position: "left" }),
    });
    list.push({
      kind: "item",
      id: "insert-col-right",
      label: "在右侧插入列",
      icon: "table",
      disabled: advancedDisabled("insertColumns", { position: "right" }),
      action: commandAction("insertColumns", { position: "right" }),
    });
    list.push({
      kind: "item",
      id: "delete-rows",
      label: "删除行",
      icon: "trash",
      disabled: advancedDisabled("deleteRows", null),
      action: commandAction("deleteRows"),
    });
    list.push({
      kind: "item",
      id: "delete-columns",
      label: "删除列",
      icon: "trash",
      disabled: advancedDisabled("deleteColumns", null),
      action: commandAction("deleteColumns"),
    });
    const numberItems: SubmenuItemSpec[] = XLSX_NUMBER_FORMATS.map((item) => ({
      id: `number-${item.value}`,
      label: item.label,
      disabled: advancedDisabled("numberFormat", { value: item.value }),
      action: commandAction("numberFormat", { value: item.value }),
    }));
    list.push(buildSubmenu("number-format", "数字格式", "hash", numberItems));
  } else if (format === "docx") {
    list.push({ kind: "separator", id: "sep-delete" });
    list.push({
      kind: "item",
      id: "delete",
      label: "删除",
      icon: "trash",
      disabled: !canAddSelection,
      action: { kind: "delete-selection" },
    });
    list.push({ kind: "separator", id: "sep-docx-advanced" });
    list.push({
      kind: "item",
      id: "add-comment",
      label: "添加批注…",
      icon: "sticky-note",
      disabled: !canAddSelection,
      keepOpen: true,
      action: { kind: "begin-comment" },
    });
    const tableItems: SubmenuItemSpec[] = DOCX_TABLE_ACTIONS.map((item) => ({
      id: `table-${item.action}`,
      label: item.label,
      disabled: advancedDisabled("tableAction", item.action),
      action: commandAction("tableAction", item.action),
    }));
    if (tableItems.some((item) => !item.disabled)) {
      list.push(buildSubmenu("docx-table", "表格", "table", tableItems));
    }
    list.push({ kind: "separator", id: "sep-select" });
    list.push({
      kind: "item",
      id: "select-all",
      label: "全选",
      icon: "check-square",
      disabled: disabledFor("selectAll"),
      action: commandAction("selectAll"),
    });
  } else if (format === "pptx") {
    const zItems: SubmenuItemSpec[] = PPTX_Z_ORDER.map((item) => ({
      id: `zorder-${item.value}`,
      label: item.label,
      disabled: advancedDisabled("zOrder", { value: item.value }),
      action: commandAction("zOrder", { value: item.value }),
    }));
    if (zItems.some((item) => !item.disabled)) {
      list.push({ kind: "separator", id: "sep-pptx-advanced" });
      list.push(buildSubmenu("zorder", "层级", "layers", zItems));
    }
    const tableItems: SubmenuItemSpec[] = PPTX_TABLE_ACTIONS.map((item) => ({
      id: item.id,
      label: item.label,
      disabled: advancedDisabled(item.command, item.args),
      action: commandAction(item.command, item.args),
    }));
    if (tableItems.some((item) => !item.disabled)) {
      list.push(buildSubmenu("pptx-table", "表格", "table", tableItems));
    }
  }
  return list;
}
