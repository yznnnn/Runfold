import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ChatContextItem } from "@runfold/agent-core";
import type {
  AvailableSkillInfo,
  ContextUsageInfo,
  ExtensionToWebviewMessage,
  MediaCaptureMode,
  ModelSourceInfo,
  PermissionMode,
  PromptRejectedMessage,
  PublicConfig,
  SessionDetails,
  SpeechStatusInfo,
} from "@runfold/protocol";
import { normalizeImageFromDataUrl } from "../image";
import type { NoticeState } from "../components/NoticeBanner";
import type { Action } from "../state";
import { vscode } from "../vscodeApi";

export interface SessionChannelOptions {
  dispatch: Dispatch<Action>;
  /** 扩展下发历史会话事件后触发，用于清理附件与输入区 */
  onSessionLoaded(): void;
  /** 扩展要求向输入区追加上下文引用 */
  onContextAdded(item: ChatContextItem): void;
  onNotice(notice: NoticeState): void;
  /** 宿主拒绝了本次提交（如上一轮仍在收尾）：带回原始输入供恢复草稿 */
  onPromptRejected(rejection: PromptRejectedMessage): void;
}

export interface SessionChannel {
  config: PublicConfig | null;
  systemPrompt: string;
  details: SessionDetails | null;
  availableSkills: AvailableSkillInfo[];
  sources: readonly ModelSourceInfo[];
  speech: SpeechStatusInfo | null;
  permissionMode: PermissionMode;
  /** 麦克风 / 摄像头采集通道：桌面端 VS Code 由扩展宿主桥接采集 */
  mediaCapture: MediaCaptureMode;
  /** 当前会话在当前模型下的上下文占用投影 */
  contextUsage: ContextUsageInfo | null;
  setDetails: Dispatch<SetStateAction<SessionDetails | null>>;
}

/**
 * 与扩展宿主通信：注册 window message 订阅，处理流式文本合批与各类会话事件，
 * 集中管理完全由扩展驱动的视图状态（配置、系统提示词、余额、会话详情、可用技能）。
 */
export function useSessionChannel(options: SessionChannelOptions): SessionChannel {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [details, setDetails] = useState<SessionDetails | null>(null);
  const [availableSkills, setAvailableSkills] = useState<AvailableSkillInfo[]>([]);
  const [sources, setSources] = useState<readonly ModelSourceInfo[]>([]);
  const [speech, setSpeech] = useState<SpeechStatusInfo | null>(null);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("conservative");
  const [mediaCapture, setMediaCapture] = useState<MediaCaptureMode>("webview");
  const [contextUsage, setContextUsage] = useState<ContextUsageInfo | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    let pendingDelta = "";
    let frame = 0;
    const flushDeltas = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      if (!pendingDelta) {
        return;
      }
      const delta = pendingDelta;
      pendingDelta = "";
      optionsRef.current.dispatch({
        type: "agent_event",
        event: { type: "text_delta", delta },
      });
    };

    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      if (message.type === "agent_event" && message.event.type === "text_delta") {
        pendingDelta += message.event.delta;
        if (!frame) {
          frame = requestAnimationFrame(flushDeltas);
        }
        return;
      }
      // 其余消息先冲刷已缓冲的流式文本，保证事件顺序
      flushDeltas();
      switch (message.type) {
        case "init": {
          setConfig(message.config);
          setSystemPrompt(message.systemPrompt ?? "");
          setAvailableSkills(message.skills ?? []);
          setSources(message.sources ?? []);
          setSpeech(message.speech ?? null);
          setPermissionMode(message.permissionMode ?? "conservative");
          setMediaCapture(message.mediaCapture ?? "webview");
          optionsRef.current.dispatch({ type: "sync_busy", busy: message.busy });
          break;
        }
        case "permission_mode": {
          setPermissionMode(message.mode);
          break;
        }
        case "available_skills": {
          setAvailableSkills(message.skills);
          break;
        }
        case "sources_updated": {
          setSources(message.sources);
          break;
        }
        case "speech_status": {
          setSpeech(message.speech);
          break;
        }
        case "agent_event": {
          optionsRef.current.dispatch({ type: "agent_event", event: message.event });
          break;
        }
        case "approval_request": {
          optionsRef.current.dispatch({ type: "approval_request", request: message.request });
          break;
        }
        case "approval_resolved": {
          optionsRef.current.dispatch({
            type: "approval_resolved",
            requestId: message.requestId,
            approved: message.approved,
          });
          break;
        }
        case "config_saved": {
          setConfig(message.config);
          break;
        }
        case "context_usage": {
          setContextUsage(message.usage);
          break;
        }
        case "session_loaded": {
          setContextUsage(null);
          optionsRef.current.dispatch({ type: "load_session", events: message.events });
          optionsRef.current.onSessionLoaded();
          break;
        }
        case "context_added": {
          optionsRef.current.onContextAdded(message.context);
          break;
        }
        case "session_details": {
          setDetails(message.details);
          break;
        }
        case "notice": {
          optionsRef.current.onNotice({ level: message.level, message: message.message });
          break;
        }
        case "prompt_rejected": {
          optionsRef.current.dispatch({ type: "prompt_rejected", requestId: message.requestId });
          optionsRef.current.onPromptRejected(message);
          break;
        }
        case "normalize_image_request": {
          const { requestId, dataUrl, name } = message;
          void (async () => {
            try {
              const normalized = await normalizeImageFromDataUrl(dataUrl, name);
              vscode.postMessage({
                type: "normalize_image_response",
                requestId,
                image: {
                  dataUrl: normalized.dataUrl,
                  ...(normalized.name ? { name: normalized.name } : {}),
                  width: normalized.width,
                  height: normalized.height,
                },
              });
            } catch (error) {
              vscode.postMessage({
                type: "normalize_image_response",
                requestId,
                error: error instanceof Error ? error.message : "图片归一化失败",
              });
            }
          })();
          break;
        }
        default:
          break;
      }
    };

    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => {
      if (frame) {
        cancelAnimationFrame(frame);
      }
      window.removeEventListener("message", handler);
    };
  }, []);

  return {
    config,
    systemPrompt,
    details,
    availableSkills,
    sources,
    speech,
    permissionMode,
    mediaCapture,
    contextUsage,
    setDetails,
  };
}
