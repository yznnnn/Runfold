import * as crypto from "node:crypto";
import * as vscode from "vscode";
import {
  AgentSession,
  normalizeContexts,
  type AgentConfig,
  type ApprovalRequest,
  type Capability,
  type ChatContextItem,
  type ImageAttachment,
  type ProviderBalance,
  type UserQuestionRequest,
  type UserQuestionResponse,
  type WebviewToExtensionMessage,
} from "@native-agent/agent-core";
import { toPublicConfig, type ConfigStore } from "./config-store";
import type { LoadedSession, SessionStore } from "./session-store";
import type { SkillManager } from "./skills/manager";
import { isSafeFileId } from "./storage";
import { CapabilityToolkit } from "./tools/index";
import { normalizeImageAttachment, normalizeImages, normalizeQuestionResponse } from "./webview-input";
import type { WebviewViewHost } from "./webview-view-host";

export const SESSION_VIEW_TYPE = "nativeAgent.session";

const IMAGE_NORMALIZATION_TIMEOUT_MS = 20000;
const IMAGE_NORMALIZATION_CACHE_LIMIT = 32;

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

export interface SessionRuntime {
  sessionId: string;
  session: AgentSession;
  toolkit: CapabilityToolkit;
  turnCounter: number;
  busy: boolean;
  runSeq: number;
  abortController?: AbortController;
  activeRunPromise?: Promise<void>;
  pendingApprovals: Map<string, (approved: boolean) => void>;
  pendingQuestions: Map<string, (response: UserQuestionResponse) => void>;
  pendingImageRequests: Map<
    string,
    (response: { image?: ImageAttachment; error?: string }) => void
  >;
  /** Webview 是否已完成初始化握手，未完成前上下文先暂存在 pendingContexts */
  webviewReady: boolean;
  pendingContexts: ChatContextItem[];
  panel?: vscode.WebviewPanel;
  panelDisposables: vscode.Disposable[];
}

export interface SessionManagerOptions {
  extensionUri: vscode.Uri;
  output: vscode.OutputChannel;
  configStore: ConfigStore;
  sessionStore: SessionStore;
  skillManager: SkillManager;
  viewHost: WebviewViewHost;
  ensureInitialized(): Promise<void>;
  buildCapabilities(
    config: AgentConfig,
    apiKey: string | undefined,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[];
  buildSystemPrompt(config: AgentConfig, apiKey?: string, searchApiKey?: string): string;
  buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string;
  runPrompt(
    runtime: SessionRuntime,
    text: string,
    images?: ImageAttachment[],
    contexts?: ChatContextItem[],
  ): Promise<void>;
  openContext(runtime: SessionRuntime, context: ChatContextItem): Promise<void>;
  openUrl(runtime: SessionRuntime, url: string): Promise<void>;
  exportHtml(runtime: SessionRuntime, bodyHtml: string): Promise<void>;
  closeBrowserSession(sessionId: string): Promise<void>;
  getBalance(): ProviderBalance | null;
  refreshBalance(config: AgentConfig, apiKey: string | undefined): Promise<void>;
}

/**
 * 会话运行时与面板生命周期管理器：
 * 维护 SessionRuntime 注册表、会话标签页与序列化恢复、会话列表广播，
 * 以及运行期的审批/提问/图片归一化等待交互。
 */
export class SessionManager {
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly openingSessions = new Set<string>();
  private readonly imageNormalizationCache = new Map<string, ImageAttachment>();
  private activeSessionId: string | null = null;

  constructor(private readonly options: SessionManagerOptions) {}

  listRuntimes(): SessionRuntime[] {
    return [...this.runtimes.values()];
  }

  createNewSession(): Promise<void> {
    return this.createNewSessionInternal();
  }

  async openSession(sessionId: string): Promise<void> {
    await this.options.ensureInitialized();
    if (!isSafeFileId(sessionId)) {
      this.options.viewHost.notifyHistory("error", "非法的会话标识");
      return;
    }
    const existing = this.runtimes.get(sessionId);
    if (existing?.panel) {
      this.activeSessionId = sessionId;
      existing.panel.reveal(existing.panel.viewColumn, false);
      this.broadcastSessionList();
      return;
    }
    if (this.openingSessions.has(sessionId)) {
      return;
    }
    this.openingSessions.add(sessionId);
    try {
      let runtime = this.runtimes.get(sessionId);
      if (runtime) {
        if (runtime.activeRunPromise) {
          await runtime.activeRunPromise.catch(() => undefined);
        }
        if (this.runtimes.get(sessionId) === runtime && !runtime.panel) {
          this.runtimes.delete(sessionId);
          runtime = undefined;
        } else {
          runtime = this.runtimes.get(sessionId);
        }
        if (runtime?.panel) {
          runtime.panel.reveal(runtime.panel.viewColumn, false);
          this.broadcastSessionList();
          return;
        }
      }
      const loaded = await this.options.sessionStore.loadSession(sessionId);
      const { config, apiKey, searchApiKey } = await this.options.configStore.load();
      const created = this.buildRuntime(sessionId, loaded, config, apiKey, searchApiKey);
      this.runtimes.set(sessionId, created);
      const panel = vscode.window.createWebviewPanel(
        SESSION_VIEW_TYPE,
        "新会话",
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
        {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
          retainContextWhenHidden: true,
        },
      );
      this.attachPanel(created, panel);
      this.activeSessionId = sessionId;
      this.broadcastSessionList();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[sessions] 打开会话失败：${message}`);
      this.options.viewHost.notifyHistory("error", `打开会话失败：${message}`);
    } finally {
      this.openingSessions.delete(sessionId);
    }
  }

  async reviveSessionPanel(panel: vscode.WebviewPanel, sessionId: string): Promise<void> {
    try {
      await this.options.ensureInitialized();
      if (!isSafeFileId(sessionId)) {
        panel.dispose();
        return;
      }
      const existing = this.runtimes.get(sessionId);
      if (existing?.panel && existing.panel !== panel) {
        panel.dispose();
        return;
      }
      if (existing) {
        this.attachPanel(existing, panel);
      } else {
        const loaded = await this.options.sessionStore.loadSession(sessionId);
        const { config, apiKey, searchApiKey } = await this.options.configStore.load();
        const runtime = this.buildRuntime(sessionId, loaded, config, apiKey, searchApiKey);
        this.runtimes.set(sessionId, runtime);
        this.attachPanel(runtime, panel);
      }
      this.broadcastSessionList();
    } catch (error) {
      this.options.output.appendLine(
        `[sessions] 恢复会话标签失败：${error instanceof Error ? error.message : String(error)}`,
      );
      panel.dispose();
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.options.ensureInitialized();
    const runtime = this.runtimes.get(sessionId);
    if (runtime?.busy) {
      this.options.viewHost.notifyHistory(
        "error",
        "该会话正在运行，请先停止或等待完成后再删除",
      );
      this.broadcastSessionList();
      return;
    }
    try {
      await this.options.sessionStore.deleteSession(sessionId);
      if (runtime) {
        if (runtime.activeRunPromise) {
          await runtime.activeRunPromise.catch(() => undefined);
        }
        const panel = runtime.panel;
        runtime.panel = undefined;
        this.runtimes.delete(sessionId);
        for (const disposable of runtime.panelDisposables.splice(0)) {
          disposable.dispose();
        }
        panel?.dispose();
      }
      await this.options.closeBrowserSession(sessionId);
      this.broadcastSessionList();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[sessions] 删除会话失败：${message}`);
      this.options.viewHost.notifyHistory("error", `删除会话失败：${message}`);
      this.broadcastSessionList();
    }
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.options.ensureInitialized();
    try {
      await this.options.sessionStore.renameSession(sessionId, title);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[sessions] 重命名会话失败：${message}`);
      this.options.viewHost.notifyHistory("error", `重命名会话失败：${message}`);
    }
    this.broadcastSessionList();
  }

  /** 查找可接收上下文的会话运行时；没有打开的会话时自动新建一个 */
  async ensureContextRuntime(): Promise<SessionRuntime | null> {
    await this.options.ensureInitialized();
    let runtime = this.activeSessionId ? this.runtimes.get(this.activeSessionId) : undefined;
    if (!runtime?.panel) {
      runtime = [...this.runtimes.values()].find((item) => item.panel);
    }
    if (!runtime) {
      await this.createNewSessionInternal();
      runtime = this.activeSessionId ? this.runtimes.get(this.activeSessionId) : undefined;
      if (!runtime?.panel) {
        runtime = [...this.runtimes.values()].find((item) => item.panel);
      }
    }
    return runtime ?? null;
  }

  postContext(runtime: SessionRuntime, context: ChatContextItem): void {
    if (runtime.webviewReady) {
      this.options.viewHost.postToRuntime(runtime, { type: "context_added", context });
      return;
    }
    runtime.pendingContexts.push(context);
  }

  /** 单轮运行结束后，若会话面板已关闭则回收运行时 */
  releaseRuntime(runtime: SessionRuntime): void {
    if (!runtime.panel && this.runtimes.get(runtime.sessionId) === runtime) {
      this.runtimes.delete(runtime.sessionId);
    }
  }

  async refreshAfterCapabilitiesChange(): Promise<void> {
    try {
      const { config, apiKey, searchApiKey } = await this.options.configStore.load();
      for (const runtime of this.runtimes.values()) {
        if (runtime.busy) {
          continue;
        }
        const capabilities = this.options.buildCapabilities(
          config,
          apiKey,
          searchApiKey,
          runtime.sessionId,
        );
        runtime.toolkit.setCapabilities(capabilities);
        runtime.session.setSystemPrompt(
          this.options.buildSystemPromptFromCapabilities(capabilities),
        );
      }
    } catch (error) {
      this.options.output.appendLine(
        `[capabilities] 刷新会话工具失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  broadcastSessionList(): void {
    this.syncPanelTitles();
    const open = [...this.runtimes.values()].filter((runtime) => runtime.panel);
    const active = open.find((runtime) => runtime.panel?.active);
    this.activeSessionId = active?.sessionId ?? open[0]?.sessionId ?? null;
    this.options.viewHost.postToHistory({
      type: "session_list",
      activeId: this.activeSessionId,
      openIds: open.map((runtime) => runtime.sessionId),
      sessions: this.options.sessionStore.listSessions(),
    });
  }

  requestApproval(runtime: SessionRuntime, request: ApprovalRequest): Promise<boolean> {
    if (!runtime.panel) {
      return Promise.resolve(false);
    }
    this.options.output.appendLine(
      `[approval] id=${request.id} session=${runtime.sessionId} tool=${request.toolName} summary=${request.summary}`,
    );
    return new Promise<boolean>((resolve) => {
      runtime.pendingApprovals.set(request.id, resolve);
      this.options.viewHost.postToRuntime(runtime, { type: "approval_request", request });
    });
  }

  requestQuestion(
    runtime: SessionRuntime,
    request: UserQuestionRequest,
  ): Promise<UserQuestionResponse> {
    if (!runtime.panel) {
      return Promise.resolve({ status: "cancelled" });
    }
    this.options.output.appendLine(
      `[question] id=${request.id} session=${runtime.sessionId} questions=${request.questions.length}`,
    );
    return new Promise<UserQuestionResponse>((resolve) => {
      runtime.pendingQuestions.set(request.id, resolve);
    });
  }

  /** 工具读取图片时复用 Webview 的 canvas 归一化管线，并缓存结果避免重复压缩 */
  async normalizeImageForModel(
    runtime: SessionRuntime,
    dataUrl: string,
    name: string,
  ): Promise<ImageAttachment> {
    const cacheKey = crypto.createHash("sha256").update(dataUrl).digest("hex");
    const cached = this.imageNormalizationCache.get(cacheKey);
    if (cached) {
      this.imageNormalizationCache.delete(cacheKey);
      this.imageNormalizationCache.set(cacheKey, cached);
      return { ...cached, ...(name ? { name } : {}) };
    }
    const normalized = await this.requestImageNormalization(runtime, dataUrl, name);
    this.imageNormalizationCache.set(cacheKey, normalized);
    if (this.imageNormalizationCache.size > IMAGE_NORMALIZATION_CACHE_LIMIT) {
      const oldest = this.imageNormalizationCache.keys().next().value;
      if (oldest !== undefined) {
        this.imageNormalizationCache.delete(oldest);
      }
    }
    return normalized;
  }

  private async createNewSessionInternal(): Promise<void> {
    try {
      await this.options.ensureInitialized();
      const sessionId = this.options.sessionStore.createSessionId();
      await this.openSession(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[sessions] 新建会话失败：${message}`);
      this.options.viewHost.notifyHistory("error", `新建会话失败：${message}`);
    }
  }

  private buildRuntime(
    sessionId: string,
    loaded: LoadedSession | null,
    config: AgentConfig,
    apiKey: string | undefined,
    searchApiKey: string | undefined,
  ): SessionRuntime {
    const capabilities = this.options.buildCapabilities(config, apiKey, searchApiKey, sessionId);
    const toolkit = new CapabilityToolkit(capabilities);
    const session = new AgentSession({
      toolRegistry: toolkit,
      systemPrompt: this.options.buildSystemPromptFromCapabilities(capabilities),
      supportsVision: config.supportsVision,
      contextWindow: config.contextWindow,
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
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      pendingImageRequests: new Map(),
      webviewReady: false,
      pendingContexts: [],
      panelDisposables: [],
    };
  }

  private attachPanel(runtime: SessionRuntime, panel: vscode.WebviewPanel): void {
    runtime.panel = panel;
    runtime.webviewReady = false;
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
    };
    panel.iconPath = vscode.Uri.joinPath(this.options.extensionUri, "assets", "agent.svg");
    panel.webview.html = this.options.viewHost.renderHtml(
      panel.webview,
      "session",
      runtime.sessionId,
    );
    runtime.panelDisposables = [
      panel.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
        void this.onSessionMessage(runtime, message).catch((error) => {
          this.options.output.appendLine(
            `[session:${runtime.sessionId}] 处理消息失败：${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }),
      panel.onDidDispose(() => {
        this.handlePanelDispose(runtime, panel);
      }),
      panel.onDidChangeViewState((event) => {
        if (event.webviewPanel.active) {
          this.activeSessionId = runtime.sessionId;
          this.broadcastSessionList();
        }
      }),
    ];
  }

  private handlePanelDispose(runtime: SessionRuntime, panel: vscode.WebviewPanel): void {
    if (runtime.panel !== panel) {
      return;
    }
    runtime.panel = undefined;
    runtime.webviewReady = false;
    runtime.pendingContexts = [];
    for (const disposable of runtime.panelDisposables.splice(0)) {
      disposable.dispose();
    }
    runtime.abortController?.abort();
    this.rejectAllApprovals(runtime);
    this.rejectAllQuestions(runtime);
    this.rejectAllImageRequests(runtime, "会话已关闭");
    if (!runtime.busy && this.runtimes.get(runtime.sessionId) === runtime) {
      this.runtimes.delete(runtime.sessionId);
      void this.options.closeBrowserSession(runtime.sessionId);
    }
    this.broadcastSessionList();
  }

  private async onSessionMessage(
    runtime: SessionRuntime,
    message: WebviewToExtensionMessage,
  ): Promise<void> {
    const { viewHost, configStore, sessionStore, skillManager } = this.options;
    switch (message.type) {
      case "init": {
        await this.options.ensureInitialized();
        const { config, apiKey, searchApiKey } = await configStore.load();
        viewHost.postToRuntime(runtime, {
          type: "init",
          config: toPublicConfig(config, apiKey, searchApiKey),
          busy: runtime.busy,
          systemPrompt: this.options.buildSystemPrompt(config, apiKey, searchApiKey),
          skills: skillManager.getPromptSkills(),
        });
        const loaded = await sessionStore.loadSession(runtime.sessionId);
        viewHost.postToRuntime(runtime, {
          type: "session_loaded",
          sessionId: runtime.sessionId,
          events: loaded?.events ?? [],
        });
        viewHost.postToRuntime(runtime, { type: "balance", balance: this.options.getBalance() });
        runtime.webviewReady = true;
        for (const context of runtime.pendingContexts.splice(0)) {
          viewHost.postToRuntime(runtime, { type: "context_added", context });
        }
        void this.options.refreshBalance(config, apiKey);
        break;
      }
      case "send_prompt": {
        await this.options.runPrompt(
          runtime,
          message.text,
          normalizeImages(message.images),
          normalizeContexts(message.contexts),
        );
        break;
      }
      case "approval_response": {
        this.resolveApproval(runtime, message.requestId, Boolean(message.approved));
        break;
      }
      case "answer_question": {
        this.resolveQuestion(
          runtime,
          message.requestId,
          normalizeQuestionResponse(message.response),
        );
        break;
      }
      case "normalize_image_response": {
        this.resolveImageNormalization(runtime, message);
        break;
      }
      case "abort": {
        runtime.abortController?.abort();
        this.rejectAllApprovals(runtime);
        this.rejectAllQuestions(runtime);
        this.rejectAllImageRequests(runtime, "已中止");
        break;
      }
      case "get_session_details": {
        try {
          const details = await sessionStore.getSessionDetails(runtime.sessionId);
          viewHost.postToRuntime(runtime, { type: "session_details", details });
        } catch (error) {
          viewHost.postToRuntime(runtime, {
            type: "notice",
            level: "error",
            message: `读取会话详情失败：${error instanceof Error ? error.message : String(error)}`,
          });
        }
        break;
      }
      case "export_html": {
        await this.options.exportHtml(runtime, String(message.bodyHtml ?? ""));
        break;
      }
      case "open_context": {
        await this.options.openContext(runtime, message.context);
        break;
      }
      case "open_url": {
        const url = String(message.url ?? "").trim();
        if (/^https?:\/\//i.test(url)) {
          await this.options.openUrl(runtime, url);
        }
        break;
      }
      default:
        break;
    }
  }

  private syncPanelTitles(): void {
    const summaries = new Map(
      this.options.sessionStore.listSessions().map((session) => [session.id, session]),
    );
    for (const runtime of this.runtimes.values()) {
      if (!runtime.panel) {
        continue;
      }
      runtime.panel.title = summaries.get(runtime.sessionId)?.title ?? "新会话";
    }
  }

  private resolveApproval(
    runtime: SessionRuntime,
    requestId: string,
    approved: boolean,
  ): void {
    const resolve = runtime.pendingApprovals.get(requestId);
    if (!resolve) {
      return;
    }
    runtime.pendingApprovals.delete(requestId);
    resolve(approved);
    this.options.viewHost.postToRuntime(runtime, {
      type: "approval_resolved",
      requestId,
      approved,
    });
  }

  private rejectAllApprovals(runtime: SessionRuntime): void {
    if (runtime.pendingApprovals.size === 0) {
      return;
    }
    const pending = [...runtime.pendingApprovals.entries()];
    runtime.pendingApprovals.clear();
    for (const [requestId, resolve] of pending) {
      resolve(false);
      this.options.viewHost.postToRuntime(runtime, {
        type: "approval_resolved",
        requestId,
        approved: false,
      });
    }
  }

  private resolveImageNormalization(
    runtime: SessionRuntime,
    message: Extract<WebviewToExtensionMessage, { type: "normalize_image_response" }>,
  ): void {
    const resolve = runtime.pendingImageRequests.get(message.requestId);
    if (!resolve) {
      return;
    }
    runtime.pendingImageRequests.delete(message.requestId);
    const image = normalizeImageAttachment(message.image);
    if (image) {
      resolve({ image });
    } else {
      resolve({ error: message.error || "图片归一化返回无效结果" });
    }
  }

  private rejectAllImageRequests(runtime: SessionRuntime, reason: string): void {
    if (runtime.pendingImageRequests.size === 0) {
      return;
    }
    const pending = [...runtime.pendingImageRequests.values()];
    runtime.pendingImageRequests.clear();
    for (const resolve of pending) {
      resolve({ error: reason });
    }
  }

  private requestImageNormalization(
    runtime: SessionRuntime,
    dataUrl: string,
    name: string,
  ): Promise<ImageAttachment> {
    if (!runtime.panel) {
      return Promise.reject(new Error("当前没有可用的会话窗口，无法压缩图片"));
    }
    const requestId = crypto.randomUUID();
    return new Promise<ImageAttachment>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!runtime.pendingImageRequests.delete(requestId)) {
          return;
        }
        reject(new Error("图片归一化超时"));
      }, IMAGE_NORMALIZATION_TIMEOUT_MS);
      runtime.pendingImageRequests.set(requestId, ({ image, error }) => {
        clearTimeout(timer);
        if (image) {
          resolve(image);
        } else {
          reject(new Error(error || "图片归一化失败"));
        }
      });
      this.options.viewHost.postToRuntime(runtime, {
        type: "normalize_image_request",
        requestId,
        dataUrl,
        name,
      });
    });
  }

  private resolveQuestion(
    runtime: SessionRuntime,
    requestId: string,
    response: UserQuestionResponse,
  ): void {
    const resolve = runtime.pendingQuestions.get(requestId);
    if (!resolve) {
      return;
    }
    runtime.pendingQuestions.delete(requestId);
    this.options.output.appendLine(
      `[question] id=${requestId} session=${runtime.sessionId} status=${response.status}`,
    );
    resolve(response);
  }

  private rejectAllQuestions(runtime: SessionRuntime): void {
    if (runtime.pendingQuestions.size === 0) {
      return;
    }
    const pending = [...runtime.pendingQuestions.entries()];
    runtime.pendingQuestions.clear();
    for (const [requestId, resolve] of pending) {
      this.options.output.appendLine(
        `[question] id=${requestId} session=${runtime.sessionId} status=cancelled`,
      );
      resolve({ status: "cancelled" });
    }
  }
}
