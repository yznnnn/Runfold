import { useEffect, useReducer, useRef, useState } from "react";
import { buildContentFromSegments, type UserQuestionResponse } from "@runfold/agent-core";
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
import { buildExportBody } from "../export-html";
import { useAttachments } from "../session/useAttachments";
import { useComposer } from "../session/useComposer";
import { useSessionChannel } from "../session/useSessionChannel";
import { useVoiceInput } from "../session/useVoiceInput";
import { INITIAL_STATE, reducer } from "../state";
import { formatUsageBreakdown, summarizeSessionUsage } from "../usage";
import { vscode } from "../vscodeApi";

/** 会话标签页：组装消息状态、扩展通道、输入区与附件，并承接发送/审批/导出等会话动作 */
export function SessionApp() {
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [imagePreview, setImagePreview] = useState<ImagePreviewRequest | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  // 仅当用户停留在底部附近时才跟随输出自动滚动；向上翻看历史时保持当前位置
  const followOutputRef = useRef(true);

  const attachments = useAttachments((message) => setNotice({ level: "error", message }));
  const composer = useComposer();
  const voiceCancelRef = useRef<() => void>(() => undefined);
  const channel = useSessionChannel({
    dispatch,
    onSessionLoaded: () => {
      voiceCancelRef.current();
      attachments.clear();
      composer.resetToTextOnly();
      setCameraOpen(false);
      setNotice(null);
      followOutputRef.current = true;
    },
    onContextAdded: (item) => composer.appendContext(item),
    onNotice: (next) => setNotice(next),
  });
  const voice = useVoiceInput({
    speech: channel.speech,
    insertText: (text) => {
      composer.insertText(text);
      composer.composerRef.current?.focus();
    },
    onNotice: (message) => setNotice({ level: "error", message }),
  });
  voiceCancelRef.current = voice.cancel;

  useEffect(() => {
    const element = listRef.current;
    if (element && followOutputRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [state.messages, state.pendingApprovals]);

  const handleMessagesScroll = () => {
    const element = listRef.current;
    if (!element) {
      return;
    }
    const distanceToBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    followOutputRef.current = distanceToBottom <= 24;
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
    followOutputRef.current = true;
    dispatch({
      type: "local_submit",
      text,
      images,
      contexts: pendingContexts,
      timestamp: Date.now(),
    });
    vscode.postMessage({ type: "send_prompt", text, images, contexts: pendingContexts });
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

  return (
    <ImagePreviewContext.Provider value={{ open: (request) => setImagePreview(request) }}>
      <div className="agent-root">
        <NoticeBanner notice={notice} onClose={() => setNotice(null)} />

        <AskUserContext.Provider value={{ busy: state.busy, answer: answerQuestion }}>
          <MessageList
            messages={state.messages}
            listRef={listRef}
            onScroll={handleMessagesScroll}
          />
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
          <CameraCapture onCapture={handleCameraCapture} onClose={() => setCameraOpen(false)} />
        )}

        {imagePreview && (
          <ImageLightbox preview={imagePreview} onClose={() => setImagePreview(null)} />
        )}
      </div>
    </ImagePreviewContext.Provider>
  );
}
