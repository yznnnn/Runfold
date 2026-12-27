import { useSyncExternalStore } from "react";
import { MessageSquarePlus } from "lucide-react";
import type { OfficeFormat } from "@runfold/protocol";
import { getActiveSelection, subscribeActiveSelection } from "./office-selection";

interface OfficeAddContextButtonProps {
  format: OfficeFormat;
  docxHasSelection: boolean;
  enabled: boolean;
  onAddSelection: () => void;
}

/**
 * 顶栏“添加到对话”按钮：独立订阅 XLSX/PPTX 选区，
 * 避免选区拖动时整棵 OfficeView 重渲染。
 */
export function OfficeAddContextButton({
  format,
  docxHasSelection,
  enabled,
  onAddSelection,
}: OfficeAddContextButtonProps) {
  const activeSelection = useSyncExternalStore(subscribeActiveSelection, getActiveSelection);
  const canAdd =
    enabled && (format === "docx" ? docxHasSelection : activeSelection?.format === format);
  return (
    <button
      type="button"
      className="office-tool office-add-context"
      title="添加选区到对话"
      aria-label="添加选区到对话"
      disabled={!canAdd}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onAddSelection}
    >
      <MessageSquarePlus size={14} />
    </button>
  );
}
