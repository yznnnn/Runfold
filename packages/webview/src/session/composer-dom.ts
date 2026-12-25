import { contextKey, type ComposerContentSegment } from "@native-agent/agent-core/chat-context";
import type { ChatContextItem } from "@native-agent/agent-core/types";
import { createFileRefElement } from "../FileRefChip";

/** 在 contenteditable 输入区里构造与消息中一致的内联文件引用 chip */
export function createComposerChip(item: ChatContextItem): HTMLElement {
  const chip = createFileRefElement(item);
  chip.contentEditable = "false";
  chip.dataset.contextKey = contextKey(item);
  return chip;
}

/** 从 contenteditable DOM 读取当前输入内容（文本 + 内联 chip） */
export function readSegmentsFromDom(
  root: HTMLElement | null,
  knownSegments: ComposerContentSegment[],
): ComposerContentSegment[] {
  if (!root) {
    return [];
  }
  const chipMap = new Map<string, ChatContextItem>();
  for (const segment of knownSegments) {
    if (segment.type === "context") {
      chipMap.set(contextKey(segment.item), segment.item);
    }
  }
  const segments: ComposerContentSegment[] = [];
  const pushText = (text: string) => {
    if (!text) {
      return;
    }
    const last = segments[segments.length - 1];
    if (last && last.type === "text") {
      last.text += text;
    } else {
      segments.push({ type: "text", text });
    }
  };
  let hasContent = false;
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      if (text) {
        pushText(text);
        hasContent = true;
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }
    const element = node as HTMLElement;
    if (element.classList.contains("file-ref")) {
      const item = chipMap.get(element.dataset.contextKey ?? "");
      if (item) {
        segments.push({ type: "context", item });
        hasContent = true;
      }
      return;
    }
    if (element.tagName === "BR") {
      pushText("\n");
      hasContent = true;
      return;
    }
    const isBlock = element.tagName === "DIV" || element.tagName === "P";
    if (isBlock && hasContent) {
      pushText("\n");
    }
    for (const child of Array.from(element.childNodes)) {
      walk(child);
    }
  };
  for (const child of Array.from(root.childNodes)) {
    walk(child);
  }
  return segments;
}

/** 按分段重绘 contenteditable 输入区的子节点 */
export function renderSegmentsToDom(
  root: HTMLElement | null,
  segments: ComposerContentSegment[],
): void {
  if (!root) {
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const segment of segments) {
    if (segment.type === "text") {
      if (segment.text) {
        fragment.appendChild(document.createTextNode(segment.text));
      }
    } else {
      fragment.appendChild(createComposerChip(segment.item));
    }
  }
  root.replaceChildren(fragment);
}

/** 将光标移动到输入区末尾 */
export function placeCaretAtEnd(root: HTMLElement): void {
  try {
    const range = document.createRange();
    range.selectNodeContents(root);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  } catch {
    // 忽略选区恢复失败
  }
}

/** 在选区处插入纯文本；选区不在输入区内时追加到末尾 */
export function insertPlainText(root: HTMLElement, text: string): void {
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    if (root.contains(range.commonAncestorContainer)) {
      range.deleteContents();
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
  }
  root.appendChild(document.createTextNode(text));
}
