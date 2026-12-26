import type * as vscode from "vscode";
import {
  AgentSession,
  type AgentConfig,
  type Capability,
  type ChatContextItem,
} from "@native-agent/agent-core";
import { CapabilityToolkit } from "../../tools/index";
import type { LoadedSession } from "../store/session-store";
import { resolveMaxOutputTokens } from "./context-budget";

export const SESSION_VIEW_TYPE = "nativeAgent.session";

export interface SessionRuntime {
  sessionId: string;
  session: AgentSession;
  toolkit: CapabilityToolkit;
  turnCounter: number;
  busy: boolean;
  runSeq: number;
  abortController?: AbortController;
  activeRunPromise?: Promise<void>;
  /** Webview 是否已完成初始化握手，未完成前上下文先暂存在 pendingContexts */
  webviewReady: boolean;
  pendingContexts: ChatContextItem[];
  panel?: vscode.WebviewPanel;
  panelDisposables: vscode.Disposable[];
}

export interface SessionRuntimeDeps {
  buildCapabilities(
    config: AgentConfig,
    apiKey: string | undefined,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[];
  buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string;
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
  apiKey: string | undefined,
  searchApiKey: string | undefined,
): SessionRuntime {
  const capabilities = deps.buildCapabilities(config, apiKey, searchApiKey, sessionId);
  const toolkit = new CapabilityToolkit(capabilities);
  const maxOutputTokens = resolveMaxOutputTokens(config);
  const session = new AgentSession({
    toolRegistry: toolkit,
    systemPrompt: deps.buildSystemPromptFromCapabilities(capabilities),
    supportsVision: config.supportsVision,
    contextWindow: config.contextWindow,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  });
  let turnCounter = 0;
  if (loaded) {
    session.hydrate(loaded.history);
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
    panelDisposables: [],
  };
}
