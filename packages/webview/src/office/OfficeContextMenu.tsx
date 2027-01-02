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
import { commandStoreOf, runEngineCommand } from "./office-engine/commands";
import {
  canActivatePptxCanvasOnRightClick,
  deleteDocxSelection,
  readDocxCommentTarget,
  shouldInterceptContextMenu,
  submitDocxComment,
} from "./office-engine/context-menu";
import {
  buildContextMenuEntries,
  type MenuAction,
  type MenuEntrySpec,
  type MenuIconId,
  type SubmenuItemSpec,
} from "./context-menu/model";

const MENU_ICONS: Record<MenuIconId, ReactNode> = {
  "message-plus": <MessageSquarePlus size={14} />,
  trash: <Trash2 size={14} />,
  layers: <Layers size={14} />,
  table: <Table2 size={14} />,
  scissors: <Scissors size={14} />,
  copy: <Copy size={14} />,
  paste: <ClipboardPaste size={14} />,
  "clipboard-type": <ClipboardType size={14} />,
  eraser: <Eraser size={14} />,
  hash: <Hash size={14} />,
  "sticky-note": <StickyNote size={14} />,
  "check-square": <SquareCheckBig size={14} />,
};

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

  const executeCommand = useCallback(
    async (id: string, args: unknown) => {
      const message = await runEngineCommand(store, id, args);
      if (message) {
        onError(message);
      }
    },
    [onError, store],
  );

  const beginComment = useCallback(async () => {
    const result = await readDocxCommentTarget(api);
    if ("error" in result) {
      onError(result.error);
      return;
    }
    setOpenSubmenuId(null);
    setSubmenuActiveIndex(-1);
    setCommentText("");
    setCommentTarget(result.target);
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
    const message = await submitDocxComment(api, target, text);
    setCommentBusy(false);
    if (message) {
      onError(message);
    } else {
      onClose();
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

  const entries = useMemo<MenuEntrySpec[]>(() => {
    // 订阅命令状态版本，确保引擎命令可用性变化时重建菜单项
    void storeVersion;
    return buildContextMenuEntries({
      format,
      canAddSelection,
      pptxShapeSelected,
      pptxTextSelected,
      pptxHasTextRange,
      commandStore: store,
    });
  }, [
    canAddSelection,
    format,
    pptxHasTextRange,
    pptxShapeSelected,
    pptxTextSelected,
    store,
    storeVersion,
  ]);

  const runAction = useCallback(
    (action: MenuAction): Promise<void> | void => {
      if (action.kind === "command") {
        return executeCommand(action.command, action.args);
      }
      if (action.kind === "add-selection") {
        return onAddSelection();
      }
      if (action.kind === "begin-comment") {
        return beginComment();
      }
      return (async () => {
        const message = await deleteDocxSelection(api);
        if (message) {
          onError(message);
        }
      })();
    },
    [api, beginComment, executeCommand, onAddSelection, onError],
  );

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
          (entry): entry is Extract<MenuEntrySpec, { kind: "submenu" }> =>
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

  const openSubmenu = useCallback((entry: Extract<MenuEntrySpec, { kind: "submenu" }>) => {
    if (entry.disabled) {
      return;
    }
    setOpenSubmenuId(entry.id);
    setSubmenuActiveIndex(-1);
  }, []);

  const activate = useCallback(
    (entry: MenuEntrySpec) => {
      if (entry.kind === "item") {
        if (entry.disabled) {
          return;
        }
        if (!entry.keepOpen) {
          onClose();
        }
        void runAction(entry.action);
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
    [onClose, runAction],
  );

  const activateSubmenuItem = useCallback(
    (item: SubmenuItemSpec) => {
      if (item.disabled) {
        return;
      }
      onClose();
      void runAction(item.action);
    },
    [onClose, runAction],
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
                    {MENU_ICONS[entry.icon]}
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
                {MENU_ICONS[entry.icon]}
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
      if (!shouldInterceptContextMenu(format, target)) {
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

    const handlePptxMouseDown = (event: MouseEvent) => {
      if (disposed || format !== "pptx" || event.button !== 2) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (!canActivatePptxCanvasOnRightClick(api, getActiveSelection(), target)) {
        return;
      }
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
