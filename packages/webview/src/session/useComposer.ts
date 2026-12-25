import { useRef, useState, type RefObject } from "react";
import type { ComposerContentSegment } from "@native-agent/agent-core/chat-context";
import type { ChatContextItem } from "@native-agent/agent-core/types";
import {
  insertPlainText,
  placeCaretAtEnd,
  readSegmentsFromDom,
  renderSegmentsToDom,
} from "./composer-dom";
import {
  appendContextSegments,
  buildComposerUiState,
  textOnlySegments,
} from "./composer-segments";

export interface ComposerController {
  composerRef: RefObject<HTMLDivElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  composingRef: RefObject<boolean>;
  ui: { empty: boolean; canSend: boolean };
  slashQuery: string | null;
  /** 读取当前输入分段（文本 + 内联上下文 chip） */
  read(): ComposerContentSegment[];
  /** 按分段重绘输入区并同步 UI 状态 */
  render(segments: ComposerContentSegment[]): void;
  /** 用户编辑 DOM 后回读分段并刷新 UI 状态 */
  syncFromDom(): void;
  /** 在光标处插入纯文本（粘贴用） */
  insertText(text: string): void;
  /** 追加一个上下文引用（自动去重与整理空白） */
  appendContext(item: ChatContextItem): void;
  /** 清空内联上下文，仅保留文本 */
  resetToTextOnly(): void;
  /** 应用技能斜杠命令：替换为 /技能名 并把光标移到末尾 */
  applySkill(name: string): void;
}

/**
 * 输入区控制器：封装 contenteditable 的读写、上下文 chip 注入与技能命令补全，
 * 会话页面只负责提供消息发送等业务动作。
 */
export function useComposer(): ComposerController {
  const composerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const segmentsRef = useRef<ComposerContentSegment[]>([]);
  const composingRef = useRef(false);
  const [ui, setUi] = useState({ empty: true, canSend: false });
  const [slashQuery, setSlashQuery] = useState<string | null>(null);

  const updateUi = (segments: ComposerContentSegment[]) => {
    const next = buildComposerUiState(segments);
    setSlashQuery(next.slashQuery);
    setUi({ empty: next.empty, canSend: next.canSend });
  };

  const read = () => readSegmentsFromDom(composerRef.current, segmentsRef.current);

  const render = (segments: ComposerContentSegment[]) => {
    segmentsRef.current = segments;
    renderSegmentsToDom(composerRef.current, segments);
    updateUi(segments);
  };

  const syncFromDom = () => {
    const segments = read();
    segmentsRef.current = segments;
    updateUi(segments);
  };

  const insertText = (text: string) => {
    const root = composerRef.current;
    if (!root) {
      return;
    }
    insertPlainText(root, text);
    syncFromDom();
  };

  const appendContext = (item: ChatContextItem) => {
    const next = appendContextSegments(read(), item);
    if (!next) {
      return;
    }
    render(next);
    const root = composerRef.current;
    if (root && document.activeElement === root) {
      placeCaretAtEnd(root);
    }
  };

  const resetToTextOnly = () => {
    render(textOnlySegments(read()));
  };

  const applySkill = (name: string) => {
    render([{ type: "text", text: `/${name} ` }]);
    setSlashQuery(null);
    const root = composerRef.current;
    if (root) {
      root.focus();
      placeCaretAtEnd(root);
    }
  };

  return {
    composerRef,
    fileInputRef,
    composingRef,
    ui,
    slashQuery,
    read,
    render,
    syncFromDom,
    insertText,
    appendContext,
    resetToTextOnly,
    applySkill,
  };
}
