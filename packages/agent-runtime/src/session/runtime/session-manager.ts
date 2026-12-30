import {
  normalizeContextItem,
  type AgentConfig,
  type ApprovalRequest,
  type Capability,
  type ChatContextItem,
  type ImageAttachment,
  type PermissionRequest,
  type PermissionResolution,
  type UserQuestionRequest,
  type UserQuestionResponse,
} from "@runfold/agent-core";
import type { ModelSourceInfo, SpeechStatusInfo } from "@runfold/protocol";
import type { ConfigStore } from "../../config-store";
import { resolveToolPermission } from "../../permissions/policy";
import { evaluatePermission } from "../../permissions/service";
import { isComputerActionTool } from "../../computer/grant.ts";
import type { ComputerDriverManager } from "../../computer/driver-manager.ts";
import type { SkillManager } from "../../skills/manager";
import { isSafeFileId } from "@runfold/storage";
import type { SessionPanelHandle, SessionPanelPort, SessionViewSink } from "./ports";
import { SessionInteractions } from "./interactions";
import type { SessionMediaController } from "./media-controller.ts";
import { SessionMessageRouter } from "./message-router";
import { resolveMaxOutputTokens } from "./context-budget";
import { createSessionRuntime, readContextUsage, type SessionRuntime } from "./session-runtime";
import type { SessionStore } from "@runfold/storage";

export { SESSION_VIEW_TYPE, type SessionRuntime } from "./session-runtime";

export interface SessionManagerOptions {
  panelHost: SessionPanelPort;
  configStore: ConfigStore;
  sessionStore: SessionStore;
  skillManager: SkillManager;
  log: (line: string) => void;
  viewHost: SessionViewSink;
  getWorkspaceRoot(): string;
  ensureInitialized(): Promise<void>;
  buildCapabilities(
    config: AgentConfig,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[];
  buildSystemPrompt(config: AgentConfig, searchApiKey?: string): string;
  buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string;
  runPrompt(
    runtime: SessionRuntime,
    text: string,
    images?: ImageAttachment[],
    contexts?: ChatContextItem[],
    requestId?: string,
  ): Promise<void>;
  openContext(runtime: SessionRuntime, context: ChatContextItem): Promise<void>;
  openUrl(runtime: SessionRuntime, url: string): Promise<void>;
  exportHtml(runtime: SessionRuntime, bodyHtml: string): Promise<void>;
  closeBrowserSession(sessionId: string): Promise<void>;
  computerManager?: Pick<ComputerDriverManager, "isSessionGranted" | "clearSession">;
  getSources(): Promise<ModelSourceInfo[]>;
  activateSource(id: string): Promise<void>;
  getSpeechStatus(): Promise<SpeechStatusInfo>;
  transcribeAudio(
    runtime: SessionRuntime,
    requestId: string,
    pcmBase64: string,
    sampleRate: number,
  ): Promise<void>;
  media: SessionMediaController;
}

/**
 * 会话运行时与面板生命周期管理器：
 * 维护 SessionRuntime 注册表、会话标签页与序列化恢复、会话列表广播，
 * 面板壳委托 SessionPanelHost，消息分发委托 SessionMessageRouter，
 * 运行期审批/提问/图片归一化等待交互委托 SessionInteractions。
 */
export class SessionManager {
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly openingSessions = new Set<string>();
  private readonly interactions: SessionInteractions;
  private readonly panelHost: SessionPanelPort;
  private readonly messageRouter: SessionMessageRouter;
  private activeSessionId: string | null = null;

  constructor(private readonly options: SessionManagerOptions) {
    this.interactions = new SessionInteractions({
      log: options.log,
      viewHost: options.viewHost,
    });
    this.panelHost = options.panelHost;
    this.messageRouter = new SessionMessageRouter({
      viewHost: options.viewHost,
      configStore: options.configStore,
      sessionStore: options.sessionStore,
      skillManager: options.skillManager,
      interactions: this.interactions,
      media: options.media,
      ensureInitialized: () => options.ensureInitialized(),
      buildSystemPrompt: (config, searchApiKey) =>
        options.buildSystemPrompt(config, searchApiKey),
      runPrompt: (runtime, text, images, contexts, requestId) =>
        options.runPrompt(runtime, text, images, contexts, requestId),
      openContext: (runtime, context) => options.openContext(runtime, context),
      openUrl: (runtime, url) => options.openUrl(runtime, url),
      exportHtml: (runtime, bodyHtml) => options.exportHtml(runtime, bodyHtml),
      getSources: () => options.getSources(),
      activateSource: (id) => options.activateSource(id),
      getSpeechStatus: () => options.getSpeechStatus(),
      transcribeAudio: (runtime, requestId, pcmBase64, sampleRate) =>
        options.transcribeAudio(runtime, requestId, pcmBase64, sampleRate),
      log: options.log,
    });
  }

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
      this.panelHost.reveal(existing);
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
          this.panelHost.reveal(runtime);
          this.broadcastSessionList();
          return;
        }
      }
      const loaded = await this.options.sessionStore.loadSession(sessionId);
      const { config, searchApiKey } = await this.options.configStore.load();
      const created = createSessionRuntime(this.options, sessionId, loaded, config, searchApiKey);
      this.runtimes.set(sessionId, created);
      this.panelHost.create(created);
      this.activeSessionId = sessionId;
      this.broadcastSessionList();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log(`[sessions] 打开会话失败：${message}`);
      this.options.viewHost.notifyHistory("error", `打开会话失败：${message}`);
    } finally {
      this.openingSessions.delete(sessionId);
    }
  }

  async reviveSessionPanel(panel: SessionPanelHandle, sessionId: string): Promise<void> {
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
        this.panelHost.attach(existing, panel);
      } else {
        const loaded = await this.options.sessionStore.loadSession(sessionId);
        const { config, searchApiKey } = await this.options.configStore.load();
        const runtime = createSessionRuntime(this.options, sessionId, loaded, config, searchApiKey);
        this.runtimes.set(sessionId, runtime);
        this.panelHost.attach(runtime, panel);
      }
      this.broadcastSessionList();
    } catch (error) {
      this.options.log(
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
        panel?.dispose();
      }
      this.options.media.closeSession(sessionId);
      await this.options.closeBrowserSession(sessionId);
      this.options.computerManager?.clearSession(sessionId);
      this.broadcastSessionList();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log(`[sessions] 删除会话失败：${message}`);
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
      this.options.log(`[sessions] 重命名会话失败：${message}`);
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

  postContext(runtime: SessionRuntime, raw: unknown): boolean {
    const context = normalizeContextItem(raw);
    if (!context) {
      return false;
    }
    if (runtime.webviewReady) {
      this.options.viewHost.postToRuntime(runtime, { type: "context_added", context });
      return true;
    }
    runtime.pendingContexts.push(context);
    return true;
  }

  /** 单轮运行结束后，若会话面板已关闭则回收运行时 */
  releaseRuntime(runtime: SessionRuntime): void {
    if (!runtime.panel && this.runtimes.get(runtime.sessionId) === runtime) {
      this.runtimes.delete(runtime.sessionId);
    }
  }

  /** 能力或模型配置变化后，同步各空闲会话运行时的工具、提示词与模型窗口并重算上下文占用 */
  async refreshAfterCapabilitiesChange(): Promise<void> {
    try {
      const { config, searchApiKey } = await this.options.configStore.load();
      for (const runtime of this.runtimes.values()) {
        if (runtime.busy) {
          continue;
        }
        const capabilities = this.options.buildCapabilities(
          config,
          searchApiKey,
          runtime.sessionId,
        );
        runtime.toolkit.setCapabilities(capabilities);
        runtime.session.setSystemPrompt(
          this.options.buildSystemPromptFromCapabilities(capabilities),
        );
        runtime.session.setSupportsVision(config.supportsVision);
        runtime.session.setContextWindow(config.contextWindow);
        runtime.session.setMaxOutputTokens(resolveMaxOutputTokens(config));
        this.options.viewHost.postToRuntime(runtime, {
          type: "context_usage",
          usage: readContextUsage(runtime),
        });
      }
    } catch (error) {
      this.options.log(
        `[capabilities] 刷新会话工具失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  broadcastSessionList(): void {
    this.panelHost.syncTitles(this.runtimes.values(), this.options.sessionStore.listSessions());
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
    return this.interactions.requestApproval(runtime, request);
  }

  /** 工具执行前的权限判定：结合会话挡位、工具风险分级与运行时模型配置 */
  authorize(
    runtime: SessionRuntime,
    request: PermissionRequest,
    modelContext: {
      config: AgentConfig;
      apiKey?: string;
      signal?: AbortSignal;
      siwcTokenProvider?: () => Promise<string>;
      modelFetch?: typeof fetch;
    },
  ): Promise<PermissionResolution> {
    const tool = runtime.toolkit.get(request.toolName);
    const permission = resolveToolPermission(
      request.toolName,
      request.arguments,
      tool?.permission,
    );
    if (
      this.options.computerManager &&
      isComputerActionTool(request.toolName) &&
      this.options.computerManager.isSessionGranted(runtime.sessionId)
    ) {
      const reason = "本会话已授权电脑桌面控制";
      this.options.log(
        `[permission] session=${runtime.sessionId} mode=${runtime.permissionMode} tool=${request.toolName} kind=${permission.kind} decision=allow source=rule reason=${JSON.stringify(reason)}`,
      );
      return Promise.resolve({ decision: "allow", source: "rule", reason });
    }
    return evaluatePermission({
      sessionId: runtime.sessionId,
      mode: runtime.permissionMode,
      request,
      permission,
      userRequest: runtime.latestUserRequest,
      workspaceRoot: this.options.getWorkspaceRoot(),
      config: modelContext.config,
      ...(modelContext.apiKey ? { apiKey: modelContext.apiKey } : {}),
      ...(modelContext.signal ? { signal: modelContext.signal } : {}),
      ...(modelContext.siwcTokenProvider
        ? { siwcTokenProvider: modelContext.siwcTokenProvider }
        : {}),
      ...(modelContext.modelFetch ? { modelFetch: modelContext.modelFetch } : {}),
      log: (line) => this.options.log(line),
    });
  }

  requestQuestion(
    runtime: SessionRuntime,
    request: UserQuestionRequest,
  ): Promise<UserQuestionResponse> {
    return this.interactions.requestQuestion(runtime, request);
  }

  /** 工具读取图片时复用 Webview 的 canvas 归一化管线，并缓存结果避免重复压缩 */
  normalizeImageForModel(
    runtime: SessionRuntime,
    dataUrl: string,
    name: string,
  ): Promise<ImageAttachment> {
    return this.interactions.normalizeImageForModel(runtime, dataUrl, name);
  }

  private async createNewSessionInternal(): Promise<void> {
    try {
      await this.options.ensureInitialized();
      const sessionId = this.options.sessionStore.createSessionId();
      await this.openSession(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log(`[sessions] 新建会话失败：${message}`);
      this.options.viewHost.notifyHistory("error", `新建会话失败：${message}`);
    }
  }

  handlePanelActive(runtime: SessionRuntime): void {
    this.activeSessionId = runtime.sessionId;
    this.broadcastSessionList();
  }

  handleSessionMessage(runtime: SessionRuntime, message: unknown): void {
    void this.messageRouter.handle(runtime, message).catch((error) => {
      this.options.log(
        `[session:${runtime.sessionId}] 处理消息失败：${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  handlePanelDispose(runtime: SessionRuntime, panel: SessionPanelHandle): void {
    if (runtime.panel !== panel) {
      return;
    }
    runtime.panel = undefined;
    runtime.webviewReady = false;
    runtime.pendingContexts = [];
    runtime.abortController?.abort();
    this.interactions.rejectAllApprovals(runtime);
    this.interactions.rejectAllQuestions(runtime);
    this.interactions.rejectAllImageRequests(runtime, "会话已关闭");
    this.options.media.closeSession(runtime.sessionId);
    if (!runtime.busy && this.runtimes.get(runtime.sessionId) === runtime) {
      this.runtimes.delete(runtime.sessionId);
      void this.options.closeBrowserSession(runtime.sessionId);
    }
    this.broadcastSessionList();
  }
}
