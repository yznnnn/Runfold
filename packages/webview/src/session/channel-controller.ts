import type { ChatContextItem } from "@runfold/core";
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
  WebviewToExtensionMessage,
} from "@runfold/protocol";
import type { NoticeState } from "../components/NoticeBanner";
import type { Action } from "../state";

export interface HostSessionState {
  config: PublicConfig | null;
  systemPrompt: string;
  details: SessionDetails | null;
  availableSkills: AvailableSkillInfo[];
  sources: readonly ModelSourceInfo[];
  speech: SpeechStatusInfo | null;
  permissionMode: PermissionMode;
  mediaCapture: MediaCaptureMode;
  contextUsage: ContextUsageInfo | null;
}

export const INITIAL_HOST_STATE: HostSessionState = {
  config: null,
  systemPrompt: "",
  details: null,
  availableSkills: [],
  sources: [],
  speech: null,
  permissionMode: "conservative",
  mediaCapture: "webview",
  contextUsage: null,
};

export interface NormalizedImageInfo {
  dataUrl: string;
  name?: string;
  width: number;
  height: number;
}

export interface SessionChannelControllerOptions {
  dispatch: (action: Action) => void;
  postMessage: (message: WebviewToExtensionMessage) => void;
  onHostStateChange: (state: HostSessionState) => void;
  onSessionLoaded(): void;
  onContextAdded(item: ChatContextItem): void;
  onNotice(notice: NoticeState): void;
  onPromptRejected(rejection: PromptRejectedMessage): void;
  normalizeImage?: (dataUrl: string, name?: string) => Promise<NormalizedImageInfo>;
  requestFrame?: (callback: () => void) => number;
  cancelFrame?: (handle: number) => void;
}

/**
 * 纯 TS 会话通道控制器：管理宿主驱动状态与 rAF 流式文本合批，统一处理事件顺序与副作用。
 * 不依赖 React 与 window，可在 Node 中通过注入 requestFrame / cancelFrame 直接测试。
 */
export class SessionChannelController {
  private hostState: HostSessionState = INITIAL_HOST_STATE;
  private pendingDelta = "";
  private frameId = 0;
  private disposeSubscribe?: () => void;
  private readonly options: SessionChannelControllerOptions;

  constructor(options: SessionChannelControllerOptions) {
    this.options = options;
  }

  getHostState(): HostSessionState {
    return this.hostState;
  }

  setDetails(details: SessionDetails | null): void {
    this.patchHostState({ details });
  }

  /** 绑定入站订阅源并发送 init 握手 */
  bindSource(subscribe: (handler: (message: ExtensionToWebviewMessage) => void) => () => void): void {
    this.disposeSubscribe?.();
    this.disposeSubscribe = subscribe((message) => this.handleMessage(message));
    this.options.postMessage({ type: "init" });
  }

  dispose(): void {
    if (this.frameId) {
      this.cancelFrame(this.frameId);
      this.frameId = 0;
    }
    this.pendingDelta = "";
    this.disposeSubscribe?.();
    this.disposeSubscribe = undefined;
  }

  handleMessage(message: ExtensionToWebviewMessage): void {
    if (message.type === "agent_event" && message.event.type === "text_delta") {
      this.pendingDelta += message.event.delta;
      if (!this.frameId) {
        this.frameId = this.scheduleFrame(() => this.flushDeltas());
      }
      return;
    }

    // 其余消息先冲刷已缓冲的流式文本，保证事件顺序
    this.flushDeltas();
    switch (message.type) {
      case "init": {
        this.patchHostState({
          config: message.config,
          systemPrompt: message.systemPrompt ?? "",
          availableSkills: message.skills ?? [],
          sources: message.sources ?? [],
          speech: message.speech ?? null,
          permissionMode: message.permissionMode ?? "conservative",
          mediaCapture: message.mediaCapture ?? "webview",
        });
        this.options.dispatch({ type: "sync_busy", busy: message.busy });
        break;
      }
      case "permission_mode": {
        this.patchHostState({ permissionMode: message.mode });
        break;
      }
      case "available_skills": {
        this.patchHostState({ availableSkills: message.skills });
        break;
      }
      case "sources_updated": {
        this.patchHostState({ sources: message.sources });
        break;
      }
      case "speech_status": {
        this.patchHostState({ speech: message.speech });
        break;
      }
      case "agent_event": {
        this.options.dispatch({ type: "agent_event", event: message.event });
        break;
      }
      case "approval_request": {
        this.options.dispatch({ type: "approval_request", request: message.request });
        break;
      }
      case "approval_resolved": {
        this.options.dispatch({
          type: "approval_resolved",
          requestId: message.requestId,
          approved: message.approved,
        });
        break;
      }
      case "config_saved": {
        this.patchHostState({ config: message.config });
        break;
      }
      case "context_usage": {
        this.patchHostState({ contextUsage: message.usage });
        break;
      }
      case "session_loaded": {
        this.patchHostState({ contextUsage: null });
        this.options.dispatch({ type: "load_session", events: message.events });
        this.options.onSessionLoaded();
        break;
      }
      case "context_added": {
        this.options.onContextAdded(message.context);
        break;
      }
      case "session_details": {
        this.patchHostState({ details: message.details });
        break;
      }
      case "notice": {
        this.options.onNotice({ level: message.level, message: message.message });
        break;
      }
      case "prompt_rejected": {
        this.options.dispatch({ type: "prompt_rejected", requestId: message.requestId });
        this.options.onPromptRejected(message);
        break;
      }
      case "normalize_image_request": {
        void this.handleNormalizeImage(message);
        break;
      }
      default:
        break;
    }
  }

  private patchHostState(patch: Partial<HostSessionState>): void {
    this.hostState = { ...this.hostState, ...patch };
    this.options.onHostStateChange(this.hostState);
  }

  private flushDeltas(): void {
    if (this.frameId) {
      this.cancelFrame(this.frameId);
      this.frameId = 0;
    }
    if (!this.pendingDelta) {
      return;
    }
    const delta = this.pendingDelta;
    this.pendingDelta = "";
    this.options.dispatch({
      type: "agent_event",
      event: { type: "text_delta", delta },
    });
  }

  private scheduleFrame(callback: () => void): number {
    if (this.options.requestFrame) {
      return this.options.requestFrame(callback);
    }
    if (typeof requestAnimationFrame === "function") {
      return requestAnimationFrame(callback);
    }
    return setTimeout(callback, 16) as unknown as number;
  }

  private cancelFrame(handle: number): void {
    if (this.options.cancelFrame) {
      this.options.cancelFrame(handle);
      return;
    }
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(handle);
      return;
    }
    clearTimeout(handle);
  }

  private async handleNormalizeImage(
    message: Extract<ExtensionToWebviewMessage, { type: "normalize_image_request" }>,
  ): Promise<void> {
    const { requestId, dataUrl, name } = message;
    if (!this.options.normalizeImage) {
      return;
    }
    try {
      const normalized = await this.options.normalizeImage(dataUrl, name);
      this.options.postMessage({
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
      this.options.postMessage({
        type: "normalize_image_response",
        requestId,
        error: error instanceof Error ? error.message : "图片归一化失败",
      });
    }
  }
}
