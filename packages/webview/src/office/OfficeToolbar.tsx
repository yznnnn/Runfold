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
import {
  commandStoreOf,
  readCommandStates,
  runEngineCommand,
  type CommandStateLike,
} from "./office-engine/commands";
import {
  TOOLBAR_COMMAND_IDS,
  ZOOM_MAX,
  ZOOM_MIN,
  describeZoom,
} from "./office-engine/toolbar";

function useCommandStates(api: unknown, ids: readonly string[]) {
  const store = commandStoreOf(api);
  const key = ids.join("|");
  const [states, setStates] = useState<Record<string, CommandStateLike | undefined>>({});

  useEffect(() => {
    if (!store) {
      setStates({});
      return;
    }
    const list = key.split("|");
    const refresh = () => setStates(readCommandStates(store, list));
    refresh();
    return store.subscribe(refresh);
  }, [store, key]);

  return { store, states };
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
  const ids = TOOLBAR_COMMAND_IDS[format];
  const { store, states } = useCommandStates(api, ids);

  const run = async (id: string, args: unknown) => {
    const message = await runEngineCommand(store, id, args);
    if (message) {
      onError?.(message);
    }
  };

  const commandTitle = (id: string, fallback: string): string => {
    const state = states[id];
    if (state && state.enabled === false && state.disabledReason?.message) {
      return state.disabledReason.message;
    }
    return fallback;
  };

  const zoom = describeZoom(format, states.zoom);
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
          disabled={!zoom.canZoomOut}
          onClick={() => void run("zoom", { scale: zoom.outScale })}
        >
          <Minus size={14} />
        </ToolButton>
        <button
          type="button"
          className="office-zoom-value"
          title={format === "pptx" ? "适应页面" : "重置为 100%"}
          disabled={!zoom.enabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void run("zoom", { scale: zoom.resetScale })}
        >
          {zoom.label}
        </button>
        <ToolButton
          title="放大"
          disabled={!zoom.canZoomIn}
          onClick={() => void run("zoom", { scale: zoom.inScale })}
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
