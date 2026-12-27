import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ChevronRight,
  ClipboardPaste,
  ClipboardType,
  Copy,
  Eraser,
  Hash,
  Layers,
  MessageSquarePlus,
  Scissors,
  SquareCheckBig,
  StickyNote,
  Table2,
  Trash2,
} from "lucide-react";
import type { OfficeFormat } from "@runfold/protocol";
import { getActiveSelection, subscribeActiveSelection } from "./office-selection";
import { selectAtPoint, dispatchPointerClick } from "./office-point-selection";

/**
 * Runfold 自绘右键菜单：拦截鼠标右键事件，改用官方命中测试/选区 API 同步选区后，
 * 在光标位置渲染与 VS Code 一致的紧凑中文菜单，不再依赖引擎原生菜单。
 */

const COMMAND_IDS: Record<OfficeFormat, readonly string[]> = {
  docx: ["cut", "copy", "paste", "pasteAsPlainText", "selectAll"],
  xlsx: ["cut", "copy", "paste", "pastePlainText", "clearContents"],
  pptx: ["cut", "copy", "paste", "pasteAsPlainText", "deleteObject"],
};

interface CommandStateLike {
  enabled?: boolean;
  active?: boolean | "mixed";
  value?: unknown;
  disabledReason?: { message?: string };
}

interface CommandStore {
  getState(id: string, args?: unknown): CommandStateLike | undefined;
  execute(id: string, args: unknown): Promise<unknown>;
  subscribe(listener: () => void): () => void;
}

interface SubmenuItem {
  id: string;
  label: string;
  disabled: boolean;
  run: () => void | Promise<void>;
}

type MenuEntry =
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      label: string;
      icon: ReactNode;
      disabled: boolean;
      /** 为 true 时点击不关闭菜单（用于批注输入等需要二次输入的操作） */
      keepOpen?: boolean;
      run: () => void | Promise<void>;
    }
  | {
      kind: "submenu";
      id: string;
      label: string;
      icon: ReactNode;
      disabled: boolean;
      children: SubmenuItem[];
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

function commandStoreOf(api: unknown): CommandStore | null {
  const store = (api as { commands?: CommandStore } | null | undefined)?.commands;
  return store && typeof store.getState === "function" && typeof store.execute === "function"
    ? store
    : null;
}

function resultErrorMessage(result: unknown, error: unknown): string | null {
  if (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (result && typeof result === "object" && (result as { ok?: boolean }).ok === false) {
    const failure = (result as { failure?: { message?: string } }).failure;
    return failure?.message ?? null;
  }
  return null;
}

/** DOCX 单段落选区删除：引擎右键菜单的 delete 未暴露为命令，用编辑批处理实现 */
async function deleteDocxSelection(api: any): Promise<string | null> {
  try {
    const info = await api?.readSelectionInfo?.();
    const selected = typeof info?.selectedText === "string" ? info.selectedText : "";
    if (!info?.paraId || !selected) {
      return "请先选中要删除的内容";
    }
    if (selected.includes("\n")) {
      return "暂不支持跨段落删除，请使用键盘删除";
    }
    const paragraphText = typeof info.paragraphText === "string" ? info.paragraphText : "";
    const before = typeof info.before === "string" ? info.before : "";
    let start = -1;
    if (paragraphText && before && paragraphText.startsWith(before + selected)) {
      start = before.length;
    } else if (paragraphText) {
      start = paragraphText.indexOf(selected);
    }
    if (start < 0) {
      return "无法定位当前选区，请使用键盘删除";
    }
    const read = await api.readParagraphs({ view: "accepted" });
    if (!read?.ok) {
      return read?.failure?.message ?? "读取文档版本失败";
    }
    const paragraph = (
      (read.paragraphs ?? []) as Array<{ paraId?: string; story?: string }>
    ).find((item) => item.paraId === info.paraId);
    const story = paragraph?.story || "body";
    const result = await api.applyEdits({
      expectVersion: read.version,
      steps: [
        {
          op: "deleteText",
          target: {
            kind: "range",
            story,
            start: { paraId: info.paraId, offset: start },
            end: { paraId: info.paraId, offset: start + selected.length },
            view: "accepted",
          },
        },
      ],
    });
    if (!result?.ok) {
      return result?.failure?.message ?? "删除失败";
    }
    return null;
  } catch (error) {
    return resultErrorMessage(null, error);
  }
}

interface OfficeContextMenuViewProps {
  format: OfficeFormat;
  x: number;
  y: number;
  api: unknown;
  enabled: boolean;
  docxHasSelection: boolean;
  onAddSelection: () => void | Promise<void>;
  onClose: () => void;
  onError: (message: string) => void;
}

function OfficeContextMenuView({
  format,
  x,
  y,
  api,
  enabled,
  docxHasSelection,
  onAddSelection,
  onClose,
  onError,
}: OfficeContextMenuViewProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  const [activeIndex, setActiveIndex] = useState(-1);
  const [openSubmenuId, setOpenSubmenuId] = useState<string | null>(null);
  const [submenuActiveIndex, setSubmenuActiveIndex] = useState(-1);
  const [submenuFlipLeft, setSubmenuFlipLeft] = useState(false);
  const [submenuFlipUp, setSubmenuFlipUp] = useState(false);
  const [commentTarget, setCommentTarget] = useState<{ paraId: string; search?: string } | null>(
    null,
  );
  const [commentText, setCommentText] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const activeSelection = useSyncExternalStore(
    subscribeActiveSelection,
    getActiveSelection,
    getActiveSelection,
  );
  const canAddSelection =
    enabled && (format === "docx" ? docxHasSelection : activeSelection?.format === format);
  const store = useMemo(() => commandStoreOf(api), [api]);
  const [storeVersion, setStoreVersion] = useState(0);

  useEffect(() => {
    if (!store) {
      return;
    }
    setStoreVersion((value) => value + 1);
    return store.subscribe(() => setStoreVersion((value) => value + 1));
  }, [store]);

  const stateOf = useCallback(
    (id: string, args?: unknown): CommandStateLike | undefined => {
      if (!store) {
        return undefined;
      }
      try {
        return store.getState(id, args);
      } catch {
        return undefined;
      }
    },
    [store],
  );

  const executeCommand = useCallback(
    async (id: string, args: unknown) => {
      if (!store) {
        return;
      }
      try {
        const result = await store.execute(id, args);
        const message = resultErrorMessage(result, null);
        if (message) {
          onError(message);
        }
      } catch (error) {
        const message = resultErrorMessage(null, error);
        if (message) {
          onError(message);
        }
      }
    },
    [onError, store],
  );

  const disabledFor = (id: string) => stateOf(id)?.enabled === false;
  /** 高级命令需要引擎明确报告 enabled 才视为可用，避免未知状态时误展示为可点击 */
  const advancedDisabled = (id: string, args: unknown) => stateOf(id, args)?.enabled !== true;

  const beginComment = useCallback(async () => {
    try {
      const info = await (api as any)?.readSelectionInfo?.();
      const selected = typeof info?.selectedText === "string" ? info.selectedText.trim() : "";
      if (!info?.paraId || !selected) {
        onError("请先选中要批注的文本");
        return;
      }
      setOpenSubmenuId(null);
      setSubmenuActiveIndex(-1);
      setCommentText("");
      setCommentTarget({ paraId: info.paraId, search: selected });
    } catch (error) {
      onError(resultErrorMessage(null, error) ?? "添加批注失败");
    }
  }, [api, onError]);

  const cancelComment = useCallback(() => {
    setCommentTarget(null);
    setCommentText("");
    setCommentBusy(false);
    menuRef.current?.focus({ preventScroll: true });
  }, []);

  const submitComment = useCallback(async () => {
    const target = commentTarget;
    const text = commentText.trim();
    if (!target || !text || commentBusy) {
      return;
    }
    setCommentBusy(true);
    try {
      const result = await (api as any)?.insertComment?.({
        paraId: target.paraId,
        text,
        author: "Runfold Agent",
        ...(target.search ? { search: target.search } : {}),
      });
      if (result === null || result === undefined) {
        throw new Error("当前文档不支持添加批注");
      }
      setCommentBusy(false);
      onClose();
    } catch (error) {
      setCommentBusy(false);
      onError(resultErrorMessage(null, error) ?? "添加批注失败");
    }
  }, [api, commentBusy, commentTarget, commentText, onClose, onError]);

  const pptxSelection = activeSelection?.format === "pptx" ? activeSelection : null;
  const pptxShapeSelected = pptxSelection?.target === "shape";
  const pptxTextSelected = pptxSelection?.target === "text";
  const pptxHasTextRange =
    pptxSelection?.target === "text" &&
    pptxSelection.anchor !== undefined &&
    pptxSelection.focus !== undefined &&
    pptxSelection.anchor !== pptxSelection.focus;

  const entries = useMemo<MenuEntry[]>(() => {
    // 订阅命令状态版本，确保引擎命令可用性变化时重建菜单项
    void storeVersion;
    const list: MenuEntry[] = [];
    const buildSubmenu = (
      id: string,
      label: string,
      icon: ReactNode,
      children: SubmenuItem[],
    ): MenuEntry => ({
      kind: "submenu",
      id,
      label,
      icon,
      disabled: children.length === 0 || children.every((item) => item.disabled),
      children,
    });
    list.push({
      kind: "item",
      id: "add-to-chat",
      label: "添加到对话",
      icon: <MessageSquarePlus size={14} />,
      disabled: !canAddSelection,
      run: () => onAddSelection(),
    });
    list.push({ kind: "separator", id: "sep-add" });
    if (format === "pptx" && pptxShapeSelected) {
      list.push({
        kind: "item",
        id: "delete-object",
        label: "删除对象",
        icon: <Trash2 size={14} />,
        disabled: disabledFor("deleteObject"),
        run: () => executeCommand("deleteObject", null),
      });
      const zItems: SubmenuItem[] = PPTX_Z_ORDER.map((item) => ({
        id: `zorder-${item.value}`,
        label: item.label,
        disabled: advancedDisabled("zOrder", { value: item.value }),
        run: () => executeCommand("zOrder", { value: item.value }),
      }));
      if (zItems.some((item) => !item.disabled) || pptxShapeSelected) {
        list.push(buildSubmenu("zorder", "层级", <Layers size={14} />, zItems));
      }
      const tableItems: SubmenuItem[] = PPTX_TABLE_ACTIONS.map((item) => ({
        id: item.id,
        label: item.label,
        disabled: advancedDisabled(item.command, item.args),
        run: () => executeCommand(item.command, item.args),
      }));
      if (tableItems.some((item) => !item.disabled)) {
        list.push(buildSubmenu("pptx-table", "表格", <Table2 size={14} />, tableItems));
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
      format === "pptx"
        ? !pptxTextSelected
        : format === "xlsx"
          ? disabledFor("paste")
          : false;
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
      icon: <Scissors size={14} />,
      disabled: cutCopyDisabled,
      run: () => executeCommand("cut", null),
    });
    list.push({
      kind: "item",
      id: "copy",
      label: "复制",
      icon: <Copy size={14} />,
      disabled: copyDisabled,
      run: () => executeCommand("copy", null),
    });
    list.push({
      kind: "item",
      id: "paste",
      label: "粘贴",
      icon: <ClipboardPaste size={14} />,
      disabled: pasteDisabled,
      run: () => executeCommand("paste", null),
    });
    const plainPasteId = format === "xlsx" ? "pastePlainText" : "pasteAsPlainText";
    list.push({
      kind: "item",
      id: "paste-plain",
      label: "仅粘贴为纯文本",
      icon: <ClipboardType size={14} />,
      disabled: plainPasteDisabled,
      run: () => executeCommand(plainPasteId, null),
    });
    if (format === "xlsx") {
      list.push({ kind: "separator", id: "sep-edit-end" });
      list.push({
        kind: "item",
        id: "clear-contents",
        label: "清除内容",
        icon: <Eraser size={14} />,
        disabled: disabledFor("clearContents"),
        run: () => executeCommand("clearContents", null),
      });
      list.push({ kind: "separator", id: "sep-xlsx-structure" });
      list.push({
        kind: "item",
        id: "insert-row-above",
        label: "在上方插入行",
        icon: <Table2 size={14} />,
        disabled: advancedDisabled("insertRows", { position: "above" }),
        run: () => executeCommand("insertRows", { position: "above" }),
      });
      list.push({
        kind: "item",
        id: "insert-row-below",
        label: "在下方插入行",
        icon: <Table2 size={14} />,
        disabled: advancedDisabled("insertRows", { position: "below" }),
        run: () => executeCommand("insertRows", { position: "below" }),
      });
      list.push({
        kind: "item",
        id: "insert-col-left",
        label: "在左侧插入列",
        icon: <Table2 size={14} />,
        disabled: advancedDisabled("insertColumns", { position: "left" }),
        run: () => executeCommand("insertColumns", { position: "left" }),
      });
      list.push({
        kind: "item",
        id: "insert-col-right",
        label: "在右侧插入列",
        icon: <Table2 size={14} />,
        disabled: advancedDisabled("insertColumns", { position: "right" }),
        run: () => executeCommand("insertColumns", { position: "right" }),
      });
      list.push({
        kind: "item",
        id: "delete-rows",
        label: "删除行",
        icon: <Trash2 size={14} />,
        disabled: advancedDisabled("deleteRows", null),
        run: () => executeCommand("deleteRows", null),
      });
      list.push({
        kind: "item",
        id: "delete-columns",
        label: "删除列",
        icon: <Trash2 size={14} />,
        disabled: advancedDisabled("deleteColumns", null),
        run: () => executeCommand("deleteColumns", null),
      });
      const numberItems: SubmenuItem[] = XLSX_NUMBER_FORMATS.map((item) => ({
        id: `number-${item.value}`,
        label: item.label,
        disabled: advancedDisabled("numberFormat", { value: item.value }),
        run: () => executeCommand("numberFormat", { value: item.value }),
      }));
      list.push(buildSubmenu("number-format", "数字格式", <Hash size={14} />, numberItems));
    } else if (format === "docx") {
      list.push({ kind: "separator", id: "sep-delete" });
      list.push({
        kind: "item",
        id: "delete",
        label: "删除",
        icon: <Trash2 size={14} />,
        disabled: !canAddSelection,
        run: async () => {
          const message = await deleteDocxSelection(api);
          if (message) {
            onError(message);
          }
        },
      });
      list.push({ kind: "separator", id: "sep-docx-advanced" });
      list.push({
        kind: "item",
        id: "add-comment",
        label: "添加批注…",
        icon: <StickyNote size={14} />,
        disabled: !canAddSelection,
        keepOpen: true,
        run: beginComment,
      });
      const tableItems: SubmenuItem[] = DOCX_TABLE_ACTIONS.map((item) => ({
        id: `table-${item.action}`,
        label: item.label,
        disabled: advancedDisabled("tableAction", item.action),
        run: () => executeCommand("tableAction", item.action),
      }));
      if (tableItems.some((item) => !item.disabled)) {
        list.push(buildSubmenu("docx-table", "表格", <Table2 size={14} />, tableItems));
      }
      list.push({ kind: "separator", id: "sep-select" });
      list.push({
        kind: "item",
        id: "select-all",
        label: "全选",
        icon: <SquareCheckBig size={14} />,
        disabled: disabledFor("selectAll"),
        run: () => executeCommand("selectAll", null),
      });
    } else if (format === "pptx") {
      const zItems: SubmenuItem[] = PPTX_Z_ORDER.map((item) => ({
        id: `zorder-${item.value}`,
        label: item.label,
        disabled: advancedDisabled("zOrder", { value: item.value }),
        run: () => executeCommand("zOrder", { value: item.value }),
      }));
      if (zItems.some((item) => !item.disabled)) {
        list.push({ kind: "separator", id: "sep-pptx-advanced" });
        list.push(buildSubmenu("zorder", "层级", <Layers size={14} />, zItems));
      }
      const tableItems: SubmenuItem[] = PPTX_TABLE_ACTIONS.map((item) => ({
        id: item.id,
        label: item.label,
        disabled: advancedDisabled(item.command, item.args),
        run: () => executeCommand(item.command, item.args),
      }));
      if (tableItems.some((item) => !item.disabled)) {
        list.push(buildSubmenu("pptx-table", "表格", <Table2 size={14} />, tableItems));
      }
    }
    return list;
  }, [
    api,
    beginComment,
    canAddSelection,
    executeCommand,
    format,
    onAddSelection,
    onError,
    pptxHasTextRange,
    pptxShapeSelected,
    pptxTextSelected,
    advancedDisabled,
    disabledFor,
    storeVersion,
  ]);

  const actionableIndexes = useMemo(
    () =>
      entries.reduce<number[]>((acc, entry, index) => {
        if ((entry.kind === "item" || entry.kind === "submenu") && !entry.disabled) {
          acc.push(index);
        }
        return acc;
      }, []),
    [entries],
  );

  const openSubmenuEntry =
    openSubmenuId !== null
      ? entries.find(
          (entry): entry is Extract<MenuEntry, { kind: "submenu" }> =>
            entry.kind === "submenu" && entry.id === openSubmenuId,
        )
      : undefined;
  const submenuItems = openSubmenuEntry?.children ?? [];
  const submenuActionable = useMemo(
    () =>
      submenuItems.reduce<number[]>((acc, item, index) => {
        if (!item.disabled) {
          acc.push(index);
        }
        return acc;
      }, []),
    [submenuItems],
  );

  const closeSubmenu = useCallback(() => {
    setOpenSubmenuId(null);
    setSubmenuActiveIndex(-1);
    setSubmenuFlipLeft(false);
    setSubmenuFlipUp(false);
  }, []);

  const openSubmenu = useCallback((entry: Extract<MenuEntry, { kind: "submenu" }>) => {
    if (entry.disabled) {
      return;
    }
    setOpenSubmenuId(entry.id);
    setSubmenuActiveIndex(-1);
  }, []);

  const activate = useCallback(
    (entry: MenuEntry) => {
      if (entry.kind === "item") {
        if (entry.disabled) {
          return;
        }
        if (!entry.keepOpen) {
          onClose();
        }
        void entry.run();
        return;
      }
      if (entry.kind === "submenu") {
        if (entry.disabled) {
          return;
        }
        const first = entry.children.findIndex((item) => !item.disabled);
        setOpenSubmenuId(entry.id);
        setSubmenuActiveIndex(first);
      }
    },
    [onClose],
  );

  const activateSubmenuItem = useCallback(
    (item: SubmenuItem) => {
      if (item.disabled) {
        return;
      }
      onClose();
      void item.run();
    },
    [onClose],
  );

  // 贴近视口边缘时向内收拢，并把焦点放到菜单容器（或批注输入框）以便键盘操作
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const edge = 4;
    const left = Math.max(edge, Math.min(x, window.innerWidth - rect.width - edge));
    const top = Math.max(edge, Math.min(y, window.innerHeight - rect.height - edge));
    setPosition((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
    if (commentTarget) {
      commentInputRef.current?.focus();
    } else {
      el.focus({ preventScroll: true });
    }
  }, [x, y, commentTarget]);

  useLayoutEffect(() => {
    if (!openSubmenuId) {
      setSubmenuFlipLeft(false);
      setSubmenuFlipUp(false);
      return;
    }
    const el = submenuRef.current;
    if (!el) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const flipLeft = rect.right > window.innerWidth - 4;
    const flipUp = rect.bottom > window.innerHeight - 4;
    setSubmenuFlipLeft((prev) => (prev === flipLeft ? prev : flipLeft));
    setSubmenuFlipUp((prev) => (prev === flipUp ? prev : flipUp));
  }, [openSubmenuId, position, entries]);

  useEffect(() => {
    if (openSubmenuId && !openSubmenuEntry) {
      closeSubmenu();
    }
  }, [closeSubmenu, openSubmenuEntry, openSubmenuId]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const root = menuRef.current;
      const inside = Boolean(root && event.target instanceof Node && root.contains(event.target));
      if (!inside && root) {
        onClose();
      }
    };
    const handleDismiss = () => onClose();
    const handleScroll = (event: Event) => {
      const target = event.target;
      // 忽略输入控件内部的滚动（引擎隐藏 textarea 等会因选区变化重置滚动位置）
      if (target instanceof Element && target.closest("textarea, input, [contenteditable='true']")) {
        return;
      }
      if (target instanceof Node && menuRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [onClose]);

  useEffect(() => {
    if (activeIndex < 0) {
      return;
    }
    const entry = entries[activeIndex];
    if (entry?.kind !== "item" && entry?.kind !== "submenu") {
      return;
    }
    document
      .getElementById(`office-context-menu-${entry.id}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, entries]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT")) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (commentTarget) {
        cancelComment();
      } else if (openSubmenuId) {
        closeSubmenu();
      } else {
        onClose();
      }
      return;
    }
    if (event.key === "Tab") {
      onClose();
      return;
    }
    if (openSubmenuEntry) {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        closeSubmenu();
        menuRef.current?.focus({ preventScroll: true });
        return;
      }
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "Home" ||
        event.key === "End"
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (submenuActionable.length === 0) {
          return;
        }
        const currentPos = submenuActionable.indexOf(submenuActiveIndex);
        let nextPos: number;
        if (event.key === "Home") {
          nextPos = 0;
        } else if (event.key === "End") {
          nextPos = submenuActionable.length - 1;
        } else if (event.key === "ArrowDown") {
          nextPos = currentPos < 0 ? 0 : (currentPos + 1) % submenuActionable.length;
        } else {
          nextPos =
            currentPos <= 0 ? submenuActionable.length - 1 : (currentPos - 1) % submenuActionable.length;
        }
        setSubmenuActiveIndex(submenuActionable[nextPos] ?? -1);
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        const item = submenuItems[submenuActiveIndex];
        if (item) {
          activateSubmenuItem(item);
        }
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      if (actionableIndexes.length === 0) {
        return;
      }
      const currentPos = actionableIndexes.indexOf(activeIndex);
      let nextPos: number;
      if (event.key === "Home") {
        nextPos = 0;
      } else if (event.key === "End") {
        nextPos = actionableIndexes.length - 1;
      } else if (event.key === "ArrowDown") {
        nextPos = currentPos < 0 ? 0 : (currentPos + 1) % actionableIndexes.length;
      } else {
        nextPos =
          currentPos <= 0 ? actionableIndexes.length - 1 : (currentPos - 1) % actionableIndexes.length;
      }
      setActiveIndex(actionableIndexes[nextPos] ?? -1);
      closeSubmenu();
      return;
    }
    if (event.key === "ArrowRight") {
      const entry = activeIndex >= 0 ? entries[activeIndex] : undefined;
      if (entry?.kind === "submenu" && !entry.disabled) {
        event.preventDefault();
        event.stopPropagation();
        activate(entry);
      }
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      const entry = entries[activeIndex];
      if (entry) {
        activate(entry);
      }
    }
  };

  const activeEntry = activeIndex >= 0 ? entries[activeIndex] : undefined;
  const activeDescendant =
    openSubmenuEntry && submenuActiveIndex >= 0 && submenuItems[submenuActiveIndex]
      ? `office-context-menu-${submenuItems[submenuActiveIndex].id}`
      : activeEntry?.kind === "item" || activeEntry?.kind === "submenu"
        ? `office-context-menu-${activeEntry.id}`
        : undefined;

  return createPortal(
    <div
      ref={menuRef}
      className="office-context-menu"
      role="menu"
      aria-label="上下文菜单"
      aria-activedescendant={activeDescendant}
      tabIndex={-1}
      style={{ left: position.left, top: position.top }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      {commentTarget ? (
        <form
          className="office-context-comment"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void submitComment();
          }}
        >
          <div className="office-context-comment-title">添加批注</div>
          <textarea
            ref={commentInputRef}
            className="office-context-comment-input"
            placeholder="输入批注内容…"
            value={commentText}
            disabled={commentBusy}
            rows={3}
            onChange={(event) => setCommentText(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") {
                event.preventDefault();
                cancelComment();
              } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void submitComment();
              }
            }}
          />
          <div className="office-context-comment-actions">
            <button
              type="submit"
              className="office-button"
              disabled={commentBusy || !commentText.trim()}
            >
              确定
            </button>
            <button
              type="button"
              className="office-button secondary"
              disabled={commentBusy}
              onClick={cancelComment}
            >
              取消
            </button>
          </div>
        </form>
      ) : (
        entries.map((entry, index) => {
          if (entry.kind === "separator") {
            return <div key={entry.id} role="separator" className="office-context-menu-sep" />;
          }
          const active = index === activeIndex && !entry.disabled;
          if (entry.kind === "submenu") {
            const open = openSubmenuId === entry.id && !entry.disabled;
            return (
              <div key={entry.id} className="office-context-submenu-host">
                <div
                  id={`office-context-menu-${entry.id}`}
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={open}
                  aria-disabled={entry.disabled || undefined}
                  className={`office-context-menu-item${active || open ? " active" : ""}${entry.disabled ? " disabled" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => {
                    setActiveIndex(entry.disabled ? -1 : index);
                    if (entry.disabled) {
                      closeSubmenu();
                    } else {
                      openSubmenu(entry);
                    }
                  }}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (entry.disabled) {
                      return;
                    }
                    if (openSubmenuId === entry.id) {
                      closeSubmenu();
                    } else {
                      openSubmenu(entry);
                    }
                  }}
                >
                  <span className="office-context-menu-icon" aria-hidden="true">
                    {entry.icon}
                  </span>
                  <span className="office-context-menu-label">{entry.label}</span>
                  <ChevronRight className="office-context-menu-arrow" size={12} aria-hidden="true" />
                </div>
                {open ? (
                  <div
                    ref={submenuRef}
                    className={`office-context-submenu${submenuFlipLeft ? " flip-left" : ""}${submenuFlipUp ? " flip-up" : ""}`}
                    role="menu"
                    aria-label={entry.label}
                  >
                    {entry.children.map((child, childIndex) => {
                      const childActive = childIndex === submenuActiveIndex && !child.disabled;
                      return (
                        <div
                          key={child.id}
                          id={`office-context-menu-${child.id}`}
                          role="menuitem"
                          aria-disabled={child.disabled || undefined}
                          className={`office-context-menu-item${childActive ? " active" : ""}${child.disabled ? " disabled" : ""}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => setSubmenuActiveIndex(child.disabled ? -1 : childIndex)}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            activateSubmenuItem(child);
                          }}
                        >
                          <span className="office-context-menu-label">{child.label}</span>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          }
          return (
            <div
              key={entry.id}
              id={`office-context-menu-${entry.id}`}
              role="menuitem"
              aria-disabled={entry.disabled || undefined}
              className={`office-context-menu-item${active ? " active" : ""}${entry.disabled ? " disabled" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => {
                setActiveIndex(entry.disabled ? -1 : index);
                closeSubmenu();
              }}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                activate(entry);
              }}
            >
              <span className="office-context-menu-icon" aria-hidden="true">
                {entry.icon}
              </span>
              <span className="office-context-menu-label">{entry.label}</span>
            </div>
          );
        })
      )}
    </div>,
    document.body,
  );
}

export interface OfficeContextMenuProps {
  containerRef: RefObject<HTMLDivElement | null>;
  format: OfficeFormat | null;
  docKey: string | null;
  api: unknown;
  enabled: boolean;
  docxHasSelection: boolean;
  onAddSelection: () => void | Promise<void>;
  onError: (message: string) => void;
}

export function OfficeContextMenu({
  containerRef,
  format,
  docKey,
  api,
  enabled,
  docxHasSelection,
  onAddSelection,
  onError,
}: OfficeContextMenuProps) {
  const [menuState, setMenuState] = useState<{ x: number; y: number } | null>(null);
  const requestSeqRef = useRef(0);

  const closeMenu = useCallback(() => {
    requestSeqRef.current += 1;
    setMenuState(null);
  }, []);

  useEffect(() => {
    if (!format || !docKey || !api) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    let disposed = false;

    const handleContextMenu = (event: MouseEvent) => {
      if (disposed) {
        return;
      }
      // 仅接管鼠标右键；键盘 ContextMenu 键等保留引擎默认行为
      if (event.button !== 2) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (!target) {
        return;
      }
      // 输入框保留浏览器原生菜单
      if (target.closest("input, textarea, [contenteditable='true']")) {
        return;
      }
      // XLSX 仅替换单元格网格菜单，工作表标签等保留引擎菜单
      if (format === "xlsx" && !target.closest('[data-testid="xlsx-scroll"]')) {
        return;
      }
      // PPTX 缩略图栏与备注区不替换
      if (format === "pptx" && target.closest("aside")) {
        return;
      }
      const x = event.clientX;
      const y = event.clientY;
      event.preventDefault();
      event.stopPropagation();
      const seq = ++requestSeqRef.current;
      setMenuState(null);
      void (async () => {
        let hitFound = true;
        try {
          hitFound = await selectAtPoint(api, format, x, y);
        } catch {
          // 选区同步失败时仍按当前选区展示菜单
        }
        if (disposed || seq !== requestSeqRef.current) {
          return;
        }
        // PPTX 空白处没有命中对象时由官方几何插件返回 false：不弹自绘菜单
        if (format === "pptx" && hitFound === false) {
          return;
        }
        setMenuState({ x, y });
      })();
    };

    /**
     * PPTX 画布首次交互前几何命中测试对形状返回空（文本不受影响）。在右键
     * mousedown 捕获阶段若同步命中测试为空，先补发一次左键指针序列激活画布，
     * 随后的 contextmenu 即可命中形状；空白处补发左键不会打开任何菜单。
     */
    const handlePptxMouseDown = (event: MouseEvent) => {
      if (disposed || format !== "pptx" || event.button !== 2) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest("input, textarea, [contenteditable='true'], aside")) {
        return;
      }
      // 存在文本选区/光标时画布已被激活，且补发左键会破坏选区，直接跳过
      const active = getActiveSelection();
      if (active?.format === "pptx" && active.target === "text") {
        return;
      }
      if (typeof (api as { getPositionAtPoint?: unknown }).getPositionAtPoint !== "function") {
        return;
      }
      // 形状/空白处先补发一次左键指针序列，激活画布几何命中测试
      dispatchPointerClick(event.clientX, event.clientY);
    };

    container.addEventListener("mousedown", handlePptxMouseDown, true);
    container.addEventListener("contextmenu", handleContextMenu, true);
    return () => {
      disposed = true;
      container.removeEventListener("mousedown", handlePptxMouseDown, true);
      container.removeEventListener("contextmenu", handleContextMenu, true);
      requestSeqRef.current += 1;
      setMenuState(null);
    };
  }, [api, containerRef, docKey, format]);

  if (!format || !menuState) {
    return null;
  }
  return (
    <OfficeContextMenuView
      format={format}
      x={menuState.x}
      y={menuState.y}
      api={api}
      enabled={enabled}
      docxHasSelection={docxHasSelection}
      onAddSelection={onAddSelection}
      onClose={closeMenu}
      onError={onError}
    />
  );
}
