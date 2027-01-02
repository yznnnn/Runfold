import type { ReactNode } from "react";
import {
  contextFileName,
  contextRangeLabel,
  formatContextDescription,
  type ChatContextItem,
} from "@runfold/core";
import { vscode } from "./vscodeApi";

interface FileRefChipProps {
  item: ChatContextItem;
  /** 自定义展示文本（如 Markdown 链接文字）；默认显示文件名 */
  label?: ReactNode;
  title?: string;
  className?: string;
  /** 点击打开回调：默认走扩展宿主 open_context */
  onOpen?: (item: ChatContextItem) => void;
}

const defaultOpenContext = (item: ChatContextItem) =>
  vscode.postMessage({ type: "open_context", context: item });

/** 会话中可点击的文件引用 chip，用户消息、正文行内路径与相对链接共用 */
export function FileRefChip({
  item,
  label,
  title,
  className,
  onOpen = defaultOpenContext,
}: FileRefChipProps) {
  const range = contextRangeLabel(item);
  const description = title ?? formatContextDescription(item);
  return (
    <button
      type="button"
      className={`file-ref file-ref-button${className ? ` ${className}` : ""}`}
      title={`${description}（点击打开）`}
      aria-label={`打开 ${description}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpen(item);
      }}
    >
      <span className="file-ref-name">{label ?? contextFileName(item)}</span>
      {range && <span className="file-ref-range">{range}</span>}
    </button>
  );
}

/** 供 contenteditable 输入区复用的 chip DOM 结构，样式与点击行为均与消息 chip 一致 */
export function createFileRefElement(item: ChatContextItem): HTMLElement {
  const description = formatContextDescription(item);
  const chip = document.createElement("span");
  chip.className = "file-ref file-ref-button";
  chip.title = `${description}（点击打开）`;
  chip.setAttribute("role", "button");
  chip.setAttribute("aria-label", `打开 ${description}`);
  chip.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    vscode.postMessage({ type: "open_context", context: item });
  });

  const name = document.createElement("span");
  name.className = "file-ref-name";
  name.textContent = contextFileName(item);
  chip.appendChild(name);

  const range = contextRangeLabel(item);
  if (range) {
    const rangeEl = document.createElement("span");
    rangeEl.className = "file-ref-range";
    rangeEl.textContent = range;
    chip.appendChild(rangeEl);
  }
  return chip;
}
