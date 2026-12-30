import {
  Session,
  buildModelHistory,
  type AgentConfig,
  type Capability,
  type ChatContextItem,
  type ContextStats,
  type PermissionMode,
} from "@runfold/core";
import type { ContextUsageInfo } from "@runfold/protocol";
import { DEFAULT_PERMISSION_MODE } from "../../permissions/policy";
import type { SessionPanelHandle } from "./ports";
import { CapabilityToolkit } from "../../tools/index";
import type { LoadedSession } from "@runfold/storage";
import { resolveMaxOutputTokens } from "./context-budget";

export const SESSION_VIEW_TYPE = "runfold.session";

export interface SessionRuntime {
  sessionId: string;
  session: Session;
  toolkit: CapabilityToolkit;
  turnCounter: number;
  busy: boolean;
  runSeq: number;
  abortController?: AbortController;
  activeRunPromise?: Promise<void>;
  /** Webview 是否已完成初始化握手，未完成前上下文先暂存在 pendingContexts */
  webviewReady: boolean;
  pendingContexts: ChatContextItem[];
  /** 会话级权限挡位，新会话从默认值（保守）开始，可在会话内切换 */
  permissionMode: PermissionMode;
  /** 用户本轮最新请求文本，供 AI 判断挡位核对授权 */
  latestUserRequest: string;
  panel?: SessionPanelHandle;
}

export interface SessionRuntimeDeps {
  buildCapabilities(
    config: AgentConfig,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[];
  buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string;
}

/** 把上下文投影统计转换为下发给界面的轻量快照 */
export function toContextUsageInfo(stats: ContextStats): ContextUsageInfo {
  return {
    estimatedTokens: stats.estimatedTokens,
    inputBudgetTokens: stats.inputBudgetTokens,
    contextWindow: stats.contextWindow,
    droppedTurns: stats.droppedTurns,
    droppedMessages: stats.droppedMessages,
    prunedToolResults: stats.prunedToolResults,
    omittedImages: stats.omittedImages,
    overBudget: stats.overBudget,
  };
}

/** 读取会话当前模型配置下的上下文占用投影 */
export function readContextUsage(runtime: SessionRuntime): ContextUsageInfo {
  return toContextUsageInfo(runtime.session.getContextStats());
}

function maxTurnNumber(events: Array<{ turnId: string }>): number {
  let max = 0;
  for (const event of events) {
    const match = /^t(\d+)$/.exec(event.turnId);
    if (match) {
      max = Math.max(max, Number(match[1]));
    }
  }
  return max;
}

/** 构建单个会话运行时：装配当前能力与工具集，并从已加载日志恢复模型上下文与轮次计数 */
export function createSessionRuntime(
  deps: SessionRuntimeDeps,
  sessionId: string,
  loaded: LoadedSession | null,
  config: AgentConfig,
  searchApiKey: string | undefined,
): SessionRuntime {
  const capabilities = deps.buildCapabilities(config, searchApiKey, sessionId);
  const toolkit = new CapabilityToolkit(capabilities);
  const maxOutputTokens = resolveMaxOutputTokens(config);
  const session = new Session({
    id: sessionId,
    toolRegistry: toolkit,
    systemPrompt: deps.buildSystemPromptFromCapabilities(capabilities),
    supportsVision: config.supportsVision,
    contextWindow: config.contextWindow,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  });
  let turnCounter = 0;
  if (loaded) {
    session.hydrate(buildModelHistory(loaded.events));
    turnCounter = maxTurnNumber(loaded.events);
  } else {
    session.reset();
  }
  return {
    sessionId,
    session,
    toolkit,
    turnCounter,
    busy: false,
    runSeq: 0,
    webviewReady: false,
    pendingContexts: [],
    permissionMode: DEFAULT_PERMISSION_MODE,
    latestUserRequest: "",
  };
}
