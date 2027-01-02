import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ChatContextItem } from "@runfold/core";
import type {
  AvailableSkillInfo,
  ContextUsageInfo,
  MediaCaptureMode,
  ModelSourceInfo,
  PermissionMode,
  PromptRejectedMessage,
  PublicConfig,
  SessionDetails,
  SpeechStatusInfo,
} from "@runfold/protocol";
import { mainChannel, vscode } from "../vscodeApi";
import { normalizeImageFromDataUrl } from "../image";
import type { NoticeState } from "../components/NoticeBanner";
import type { Action } from "../state";
import {
  INITIAL_HOST_STATE,
  SessionChannelController,
  type HostSessionState,
} from "./channel-controller";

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
 * 与扩展宿主通信的 React 薄壳：状态与流式合批逻辑收在纯 TS SessionChannelController 中，
 * 这里只负责挂载/卸载生命周期与把 details setter 桥接到控制器。
 */
export function useSessionChannel(options: SessionChannelOptions): SessionChannel {
  const [hostState, setHostState] = useState<HostSessionState>(INITIAL_HOST_STATE);
  const controllerRef = useRef<SessionChannelController | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const controller = new SessionChannelController({
      dispatch: (action) => optionsRef.current.dispatch(action),
      postMessage: (message) => vscode.postMessage(message),
      onHostStateChange: (next) => setHostState(next),
      onSessionLoaded: () => optionsRef.current.onSessionLoaded(),
      onContextAdded: (item) => optionsRef.current.onContextAdded(item),
      onNotice: (notice) => optionsRef.current.onNotice(notice),
      onPromptRejected: (rejection) => optionsRef.current.onPromptRejected(rejection),
      normalizeImage: (dataUrl, name) => normalizeImageFromDataUrl(dataUrl, name),
    });
    controllerRef.current = controller;
    controller.bindSource((handler) => mainChannel.onEvent(handler));
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const setDetails: Dispatch<SetStateAction<SessionDetails | null>> = (value) => {
    const next =
      typeof value === "function"
        ? value(controllerRef.current?.getHostState().details ?? hostState.details)
        : value;
    controllerRef.current?.setDetails(next);
    setHostState((prev) => ({ ...prev, details: next }));
  };

  return {
    ...hostState,
    setDetails,
  };
}
