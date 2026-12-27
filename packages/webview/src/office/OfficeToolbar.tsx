import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  Bold,
  Italic,
  Minus,
  Play,
  Plus,
  Redo2,
  SquarePlus,
  Strikethrough,
  Trash2,
  Underline,
  Undo2,
} from "lucide-react";
import type { OfficeFormat } from "@runfold/protocol";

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

const FORMAT_COMMANDS: Record<OfficeFormat, readonly string[]> = {
  docx: ["undo", "redo", "bold", "italic", "underline", "strikethrough", "zoom"],
  xlsx: ["undo", "redo", "bold", "italic", "strikethrough", "zoom"],
  pptx: ["undo", "redo", "bold", "italic", "underline", "insertSlide", "deleteSlide", "slideshow", "zoom"],
};

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 5;
const ZOOM_STEP = 0.1;

function clampZoom(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, rounded));
}

function readStates(
  store: CommandStore,
  ids: readonly string[],
): Record<string, CommandStateLike | undefined> {
  const states: Record<string, CommandStateLike | undefined> = {};
  for (const id of ids) {
    try {
      states[id] = store.getState(id);
    } catch {
      states[id] = undefined;
    }
  }
  return states;
}

function useCommandStates(api: unknown, ids: readonly string[]) {
  const store = (api as { commands?: CommandStore } | null | undefined)?.commands;
  const key = ids.join("|");
  const [states, setStates] = useState<Record<string, CommandStateLike | undefined>>({});

  useEffect(() => {
    if (!store) {
      setStates({});
      return;
    }
    const list = key.split("|");
    const refresh = () => setStates(readStates(store, list));
    refresh();
    return store.subscribe(refresh);
  }, [store, key]);

  return { store, states };
}

function errorMessage(result: unknown, error: unknown): string | null {
  if (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (result && typeof result === "object" && (result as { ok?: boolean }).ok === false) {
    const failure = (result as { failure?: { message?: string } }).failure;
    return failure?.message ?? null;
  }
  return null;
}

interface ToolButtonProps {
  title: string;
  active?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}

function ToolButton({ title, active, pressed, disabled, onClick, children }: ToolButtonProps) {
  return (
    <button
      type="button"
      className={`office-tool${active ? " active" : ""}`}
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      disabled={disabled}
      // 避免点击工具栏时夺走编辑器焦点与选区
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

const TOGGLE_BUTTONS: Record<
  OfficeFormat,
  readonly { id: string; title: string; icon: ReactNode }[]
> = {
  docx: [
    { id: "bold", title: "加粗", icon: <Bold size={14} /> },
    { id: "italic", title: "斜体", icon: <Italic size={14} /> },
    { id: "underline", title: "下划线", icon: <Underline size={14} /> },
    { id: "strikethrough", title: "删除线", icon: <Strikethrough size={14} /> },
  ],
  xlsx: [
    { id: "bold", title: "加粗", icon: <Bold size={14} /> },
    { id: "italic", title: "斜体", icon: <Italic size={14} /> },
    { id: "strikethrough", title: "删除线", icon: <Strikethrough size={14} /> },
  ],
  pptx: [
    { id: "bold", title: "加粗", icon: <Bold size={14} /> },
    { id: "italic", title: "斜体", icon: <Italic size={14} /> },
    { id: "underline", title: "下划线", icon: <Underline size={14} /> },
  ],
};

export function OfficeToolbar({
  format,
  api,
  onError,
}: {
  format: OfficeFormat;
  api: unknown;
  onError?: (message: string) => void;
}) {
  const ids = FORMAT_COMMANDS[format];
  const { store, states } = useCommandStates(api, ids);

  const run = async (id: string, args: unknown) => {
    if (!store) {
      return;
    }
    try {
      const result = await store.execute(id, args);
      const message = errorMessage(result, null);
      if (message) {
        onError?.(message);
      }
    } catch (error) {
      const message = errorMessage(null, error);
      if (message) {
        onError?.(message);
      }
    }
  };

  const commandTitle = (id: string, fallback: string): string => {
    const state = states[id];
    if (state && state.enabled === false && state.disabledReason?.message) {
      return state.disabledReason.message;
    }
    return fallback;
  };

  const zoomState = states.zoom;
  const zoomEnabled = zoomState?.enabled === true;
  const zoomValue = zoomState?.value;
  const numericScale = typeof zoomValue === "number" ? zoomValue : null;
  const pptxFit = format === "pptx" && zoomValue === "fit";
  const zoomLabel =
    pptxFit || (format === "pptx" && numericScale === null)
      ? "适应"
      : numericScale !== null
        ? `${Math.round(numericScale * 100)}%`
        : "100%";
  const zoomOutScale =
    numericScale !== null ? clampZoom(numericScale - ZOOM_STEP) : pptxFit ? 0.75 : 0.9;
  const zoomInScale =
    numericScale !== null ? clampZoom(numericScale + ZOOM_STEP) : pptxFit ? 1 : 1.1;
  const resetZoom = () => void run("zoom", { scale: format === "pptx" ? "fit" : 1 });

  const toggles = TOGGLE_BUTTONS[format];
  const slideshowState = states.slideshow;

  return (
    <div className="office-tools" role="toolbar" aria-label="格式工具栏">
      <ToolButton
        title={commandTitle("undo", "撤销")}
        disabled={!states.undo?.enabled}
        onClick={() => void run("undo", null)}
      >
        <Undo2 size={14} />
      </ToolButton>
      <ToolButton
        title={commandTitle("redo", "重做")}
        disabled={!states.redo?.enabled}
        onClick={() => void run("redo", null)}
      >
        <Redo2 size={14} />
      </ToolButton>
      <span className="office-tool-sep" aria-hidden="true" />
      {toggles.map((item) => {
        const state = states[item.id];
        const active = state?.active === true || state?.active === "mixed";
        return (
          <ToolButton
            key={item.id}
            title={commandTitle(item.id, item.title)}
            active={active}
            pressed={active}
            disabled={!state?.enabled}
            onClick={() => void run(item.id, null)}
          >
            {item.icon}
          </ToolButton>
        );
      })}
      <span className="office-tool-sep" aria-hidden="true" />
      {format === "pptx" ? (
        <>
          <ToolButton
            title={commandTitle("insertSlide", "新建幻灯片")}
            disabled={!states.insertSlide?.enabled}
            onClick={() => void run("insertSlide", {})}
          >
            <SquarePlus size={14} />
          </ToolButton>
          <ToolButton
            title={commandTitle("deleteSlide", "删除当前幻灯片")}
            disabled={!states.deleteSlide?.enabled}
            onClick={() => void run("deleteSlide", null)}
          >
            <Trash2 size={14} />
          </ToolButton>
          <span className="office-tool-sep" aria-hidden="true" />
        </>
      ) : null}
      <span className="office-zoom">
        <ToolButton
          title="缩小"
          disabled={!zoomEnabled || zoomOutScale <= ZOOM_MIN}
          onClick={() => void run("zoom", { scale: zoomOutScale })}
        >
          <Minus size={14} />
        </ToolButton>
        <button
          type="button"
          className="office-zoom-value"
          title={format === "pptx" ? "适应页面" : "重置为 100%"}
          disabled={!zoomEnabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={resetZoom}
        >
          {zoomLabel}
        </button>
        <ToolButton
          title="放大"
          disabled={!zoomEnabled || zoomInScale >= ZOOM_MAX}
          onClick={() => void run("zoom", { scale: zoomInScale })}
        >
          <Plus size={14} />
        </ToolButton>
      </span>
      {format === "pptx" ? (
        <ToolButton
          title={commandTitle("slideshow", "放映")}
          disabled={!slideshowState?.enabled}
          onClick={() => void run("slideshow", null)}
        >
          <Play size={14} />
        </ToolButton>
      ) : null}
    </div>
  );
}
