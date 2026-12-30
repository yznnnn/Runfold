import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  buildContentFromSegments,
  splitContentWithContexts,
  type UserQuestionResponse,
} from "@runfold/agent-core";
import type { PermissionMode } from "@runfold/protocol";
import { ApprovalCard } from "../components/ApprovalCard";
import { AskUserContext } from "../components/AskUserToolCard";
import { CameraCapture } from "../components/CameraCapture";
import {
  ImageLightbox,
  ImagePreviewContext,
  type ImagePreviewRequest,
} from "../components/ImageLightbox";
import { MessageList } from "../components/MessageList";
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { SessionComposer } from "../components/SessionComposer";
import { SessionDetailsModal } from "../components/SessionDetailsModal";
import { TurnRail } from "../components/TurnRail";
import { buildExportBody } from "../export-html";
import { deriveSessionTurns } from "../session/turns";
import { useAttachments } from "../session/useAttachments";
import { useComposer } from "../session/useComposer";
import { useSessionChannel } from "../session/useSessionChannel";
import { useVoiceInput } from "../session/useVoiceInput";
import { INITIAL_STATE, reducer } from "../state";
import { formatUsageBreakdown, summarizeSessionUsage } from "../usage";
import { vscode } from "../vscodeApi";

const TURN_ANCHOR_SELECTOR = "[data-turn-id]";
/** 距底部不超过该阈值视为待在底部，恢复自动跟随 */
const FOLLOW_OUTPUT_THRESHOLD_PX = 24;
/** 跳转到轮次时轮次顶部相对消息视口保留的间距 */
const TURN_SCROLL_OFFSET_PX = 12;
/** 平滑滚动未触发 scrollend 时的兜底解锁时间 */
const TURN_SCROLL_FALLBACK_MS = 900;

function findTurnAnchor(container: HTMLElement, turnId: string): HTMLElement | null {
  const anchors = container.querySelectorAll<HTMLElement>(TURN_ANCHOR_SELECTOR);
  for (const anchor of anchors) {
    if (anchor.dataset.turnId === turnId) {
      return anchor;
    }
  }
  return null;
}

/**
 * 以消息视口上部约三成处为阅读线，返回最后一个越过阅读线的轮次；
 * 触底或内容不足一屏时固定返回最后一轮。
 */
function resolveActiveTurnId(container: HTMLElement): string | null {
  const anchors = Array.from(container.querySelectorAll<HTMLElement>(TURN_ANCHOR_SELECTOR));
  if (anchors.length === 0) {
    return null;
  }
  const lastId = anchors[anchors.length - 1]?.dataset.turnId ?? null;
  const distanceToBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  if (
    distanceToBottom <= FOLLOW_OUTPUT_THRESHOLD_PX ||
    container.scrollHeight <= container.clientHeight + 1
  ) {
    return lastId;
  }
  const readingLine = container.getBoundingClientRect().top + container.clientHeight * 0.3;
  for (let index = anchors.length - 1; index >= 0; index -= 1) {
    const anchor = anchors[index];
    if (anchor && anchor.getBoundingClientRect().top <= readingLine) {
      return anchor.dataset.turnId ?? null;
    }
  }
  return anchors[0]?.dataset.turnId ?? null;
}

/** 会话标签页：组装消息状态、扩展通道、输入区与附件，并承接发送/审批/导出等会话动作 */
export function SessionApp() {
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [imagePreview, setImagePreview] = useState<ImagePreviewRequest | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // 仅当用户停留在底部附近时才跟随输出自动滚动；向上翻看历史时保持当前位置
  const followOutputRef = useRef(true);
  // 点击轮次导航触发平滑滚动期间，暂停滚动监听的跟随/高亮更新
  const navigatingRef = useRef(false);
  const stopNavigationRef = useRef<(() => void) | null>(null);
  const activeSyncFrameRef = useRef<number | null>(null);
  const turns = useMemo(
    () => deriveSessionTurns(state.messages, { busy: state.busy }),
    [state.messages, state.busy],
  );
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const attachments = useAttachments((message) => setNotice({ level: "error", message }));
  const composer = useComposer();
  const voiceCancelRef = useRef<() => void>(() => undefined);
  // 提交标识：宿主拒绝提交（prompt_rejected）时据此撤销乐观消息
  const submitSeqRef = useRef(0);
  const channel = useSessionChannel({
    dispatch,
    onSessionLoaded: () => {
      voiceCancelRef.current();
      attachments.clear();
      composer.resetToTextOnly();
      setCameraOpen(false);
      setNotice(null);
      followOutputRef.current = true;
      navigatingRef.current = false;
      setActiveTurnId(null);
    },
    onContextAdded: (item) => composer.appendContext(item),
    onNotice: (next) => setNotice(next),
    onPromptRejected: (rejection) => {
      // 恢复被拒绝提交的草稿（文本 + 内联上下文 chip + 图片），并提示原因
      composer.render(splitContentWithContexts(rejection.text, rejection.contexts ?? []));
      if (rejection.images && rejection.images.length > 0) {
        attachments.restore(rejection.images);
      }
      setNotice({ level: "info", message: rejection.reason });
      composer.composerRef.current?.focus();
    },
  });
  const voice = useVoiceInput({
    speech: channel.speech,
    mediaCapture: channel.mediaCapture,
    insertText: (text) => {
      composer.insertText(text);
      composer.composerRef.current?.focus();
    },
    onNotice: (message) => setNotice({ level: "error", message }),
  });
  voiceCancelRef.current = voice.cancel;

  useEffect(() => {
    return () => {
      stopNavigationRef.current?.();
      if (activeSyncFrameRef.current !== null) {
        cancelAnimationFrame(activeSyncFrameRef.current);
      }
    };
  }, []);

  const scheduleActiveSync = () => {
    if (activeSyncFrameRef.current !== null) {
      return;
    }
    activeSyncFrameRef.current = requestAnimationFrame(() => {
      activeSyncFrameRef.current = null;
      if (navigatingRef.current) {
        return;
      }
      const element = listRef.current;
      if (!element) {
        return;
      }
      const next = resolveActiveTurnId(element);
      setActiveTurnId((current) => (current === next ? current : next));
    });
  };

  useEffect(() => {
    const element = listRef.current;
    if (!element || !followOutputRef.current) {
      return;
    }
    element.scrollTop = element.scrollHeight;
    if (!navigatingRef.current) {
      const lastTurnId = turnsRef.current[turnsRef.current.length - 1]?.id ?? null;
      setActiveTurnId((current) => (current === lastTurnId ? current : lastTurnId));
    }
  }, [state.messages, state.pendingApprovals]);

  const handleMessagesScroll = () => {
    const element = listRef.current;
    if (!element || navigatingRef.current) {
      return;
    }
    const distanceToBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    followOutputRef.current = distanceToBottom <= FOLLOW_OUTPUT_THRESHOLD_PX;
    scheduleActiveSync();
  };

  const selectTurn = (turnId: string) => {
    const element = listRef.current;
    if (!element) {
      return;
    }
    const anchor = findTurnAnchor(element, turnId);
    if (!anchor) {
      return;
    }
    const lastTurnId = turnsRef.current[turnsRef.current.length - 1]?.id ?? null;
    // 点击最后一轮恢复自动跟随，点击其他轮暂停跟随
    followOutputRef.current = turnId === lastTurnId;
    setActiveTurnId(turnId);
    const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    const targetTop = Math.min(
      Math.max(
        0,
        anchor.getBoundingClientRect().top -
          element.getBoundingClientRect().top +
          element.scrollTop -
          TURN_SCROLL_OFFSET_PX,
      ),
      maxScrollTop,
    );
    if (Math.abs(targetTop - element.scrollTop) < 1) {
      return;
    }
    stopNavigationRef.current?.();
    let finished = false;
    let timer: number | null = null;
    const finishNavigation = () => {
      if (finished) {
        return;
      }
      finished = true;
      navigatingRef.current = false;
      element.removeEventListener("scrollend", finishNavigation);
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      if (stopNavigationRef.current === finishNavigation) {
        stopNavigationRef.current = null;
      }
    };
    navigatingRef.current = true;
    stopNavigationRef.current = finishNavigation;
    element.addEventListener("scrollend", finishNavigation, { once: true });
    timer = window.setTimeout(finishNavigation, TURN_SCROLL_FALLBACK_MS);
    element.scrollTo({
      top: targetTop,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  };

  const handleCameraCapture = (file: File) => {
    setCameraOpen(false);
    void attachments.addFiles([file]);
  };

  const submit = () => {
    const { content, contexts: contextItems } = buildContentFromSegments(composer.read());
    const text = content.trim();
    if ((!text && attachments.items.length === 0) || state.busy) {
      return;
    }
    const images = attachments.items.length > 0 ? attachments.items : undefined;
    const pendingContexts = contextItems.length > 0 ? contextItems : undefined;
    submitSeqRef.current += 1;
    const requestId = `p-${submitSeqRef.current}`;
    followOutputRef.current = true;
    dispatch({
      type: "local_submit",
      requestId,
      text,
      images,
      contexts: pendingContexts,
      timestamp: Date.now(),
    });
    vscode.postMessage({ type: "send_prompt", requestId, text, images, contexts: pendingContexts });
    composer.render([]);
    attachments.clear();
  };

  const respondApproval = (requestId: string, approved: boolean) => {
    vscode.postMessage({ type: "approval_response", requestId, approved });
  };

  const changePermissionMode = (mode: PermissionMode) => {
    if (mode === channel.permissionMode) {
      return;
    }
    vscode.postMessage({ type: "set_permission_mode", mode });
  };

  const answerQuestion = (requestId: string, response: UserQuestionResponse) => {
    vscode.postMessage({ type: "answer_question", requestId, response });
  };

  const exportConversation = () => {
    const container = listRef.current;
    if (!container || state.messages.length === 0) {
      return;
    }
    vscode.postMessage({ type: "export_html", bodyHtml: buildExportBody(container) });
  };

  const openDetails = () => {
    channel.setDetails(null);
    setDetailsOpen(true);
    vscode.postMessage({ type: "get_session_details" });
  };

  const sessionUsage = summarizeSessionUsage(state.messages);
  const sessionUsageLines = sessionUsage.breakdown
    ? formatUsageBreakdown(sessionUsage.breakdown)
    : undefined;
  const resolvedActiveTurnId =
    activeTurnId && turns.some((turn) => turn.id === activeTurnId)
      ? activeTurnId
      : (turns[turns.length - 1]?.id ?? null);

  return (
    <ImagePreviewContext.Provider value={{ open: (request) => setImagePreview(request) }}>
      <div className="agent-root session-root">
        <NoticeBanner notice={notice} onClose={() => setNotice(null)} />

        <AskUserContext.Provider value={{ busy: state.busy, answer: answerQuestion }}>
          <div className="session-main">
            <MessageList
              messages={state.messages}
              listRef={listRef}
              onScroll={handleMessagesScroll}
            />
            <TurnRail
              turns={turns}
              activeTurnId={resolvedActiveTurnId}
              onSelect={selectTurn}
            />
          </div>
        </AskUserContext.Provider>

        {state.pendingApprovals.map((request) => (
          <ApprovalCard key={request.id} request={request} onRespond={respondApproval} />
        ))}

        <SessionComposer
          busy={state.busy}
          hasMessages={state.messages.length > 0}
          config={channel.config}
          attachments={attachments.items}
          availableSkills={channel.availableSkills}
          sources={channel.sources}
          composer={composer}
          usage={sessionUsage}
          usageLines={sessionUsageLines}
          contextUsage={channel.contextUsage}
          onAddFiles={(files) => void attachments.addFiles(files)}
          onRemoveAttachment={attachments.removeAt}
          onOpenImage={(request) => setImagePreview(request)}
          onOpenCamera={() => setCameraOpen(true)}
          onExport={exportConversation}
          onOpenDetails={openDetails}
          onSubmit={submit}
          permissionMode={channel.permissionMode}
          onPermissionModeChange={changePermissionMode}
          voiceState={voice.state}
          voiceElapsedMs={voice.elapsedMs}
          voiceReady={Boolean(channel.speech?.ready)}
          onToggleVoice={voice.toggle}
        />

        {detailsOpen && (
          <SessionDetailsModal
            details={channel.details}
            systemPrompt={channel.systemPrompt}
            onClose={() => setDetailsOpen(false)}
          />
        )}

        {cameraOpen && (
          <CameraCapture
            mediaCapture={channel.mediaCapture}
            onCapture={handleCameraCapture}
            onClose={() => setCameraOpen(false)}
          />
        )}

        {imagePreview && (
          <ImageLightbox preview={imagePreview} onClose={() => setImagePreview(null)} />
        )}
      </div>
    </ImagePreviewContext.Provider>
  );
}
