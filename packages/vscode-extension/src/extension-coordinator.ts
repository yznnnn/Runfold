import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { createProxyFetch } from "@runfold/llm";
import { loadOrCreateInstanceConfig, SessionStore, SettingsStore } from "@runfold/storage";
import {
  CapabilityService,
  ConfigStore,
  describeProxyUrl,
  InstanceService,
  McpManager,
  MediaCaptureService,
  ModelCatalogService,
  ModelSourceService,
  PromptRunner,
  QuotaService,
  resolveNetworkProxy,
  SessionManager,
  SessionMediaController,
  type SessionRuntime,
  SiwcService,
  SkillManager,
  SpeechService,
  toPublicConfig,
} from "@runfold/agent-runtime";
import { BrowserBridge } from "./browser/bridge";
import { ComputerBridge } from "./computer/bridge.ts";
import { HtmlExporter } from "./export-html";
import { describeRuntimeEnvironment, VsCodeAgentHost } from "./host";
import { OfficeManager } from "./office/manager";
import { SettingsPanelHost } from "./panels/settings-panel.ts";
import { SiwcAuthService } from "./siwc-auth-service";
import { WebviewViewHost } from "./webview-view-host";
import { WorkspaceActions } from "./workspace-actions";
import { SessionPanelHost } from "./session/runtime/panel-host";

const DISABLE_AI_FEATURES_SETTING = "chat.disableAIFeatures";

/**
 * 扩展宿主侧组合根：创建并连接存储、宿主桥接、能力/模型/额度服务与会话/视图模块，
 * 只负责对象生命周期与依赖装配，具体业务规则由 services 下的服务承担。
 */
export class ExtensionCoordinator {
  private readonly settingsStore: SettingsStore;
  private readonly configStore: ConfigStore;
  private readonly siwcAuthService: SiwcAuthService;
  private readonly sessionStore: SessionStore;
  private readonly mcpManager: McpManager;
  private readonly skillManager: SkillManager;
  private readonly browserBridge: BrowserBridge;
  private readonly computerBridge: ComputerBridge;
  private readonly officeManager: OfficeManager;
  private readonly workspaceActions: WorkspaceActions;
  private readonly htmlExporter: HtmlExporter;
  /** 检测到代理时经代理转发的 fetch，供模型请求、SIWC OAuth 与模型列表复用 */
  private readonly modelFetch: typeof fetch | undefined;
  private readonly capabilityService: CapabilityService;
  private readonly modelCatalogService: ModelCatalogService;
  private readonly siwcService: SiwcService;
  private readonly quotaService: QuotaService;
  private readonly modelSourceService: ModelSourceService;
  private readonly speechService: SpeechService;
  private readonly mediaCaptureService: MediaCaptureService;
  private readonly sessionMedia: SessionMediaController;
  readonly webviewViewHost: WebviewViewHost;
  private readonly settingsPanelHost?: SettingsPanelHost;
  private readonly sessionManager: SessionManager;
  private readonly promptRunner: PromptRunner;
  private readonly instanceService: InstanceService;
  private initPromise?: Promise<void>;

  constructor(
    context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {
    const log = (line: string): void => {
      this.output.appendLine(line);
    };
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const environmentText = describeRuntimeEnvironment(workspaceRoot);
    const proxyUrl = resolveNetworkProxy({
      httpProxySetting: vscode.workspace.getConfiguration("http").get<string>("proxy"),
    });
    this.modelFetch = proxyUrl ? createProxyFetch(proxyUrl) : undefined;
    if (proxyUrl) {
      log(`[network] 检测到网络代理 ${describeProxyUrl(proxyUrl)}，模型请求与 ChatGPT 登录将经由代理`);
    }
    const globalStorageDir = context.globalStorageUri.fsPath;
    const instance = loadOrCreateInstanceConfig(globalStorageDir, log);
    const dataDir = instance.dataDir;
    const mode = instance.config.mode;
    log(
      `[storage] 当前模式 ${mode}，数据目录 ${dataDir}，机器标识 ${instance.config.machineKey}`,
    );
    this.settingsStore = new SettingsStore(context, log, dataDir, { readOnly: mode === "client" });
    this.configStore = new ConfigStore(this.settingsStore);
    this.siwcAuthService = new SiwcAuthService({
      settingsStore: this.settingsStore,
      log,
      fetch: this.modelFetch,
    });
    this.instanceService = new InstanceService({
      context,
      log,
      adminDir: path.join(context.extensionUri.fsPath, "dist", "admin"),
      instanceRoot: globalStorageDir,
      instance,
      settingsStore: this.settingsStore,
      skillsDir: path.join(dataDir, "skills"),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(this.modelFetch ? { upstreamFetch: this.modelFetch } : {}),
      speech: {
        getStatus: () => this.speechService.getStatus(),
        startDownload: () => this.speechService.startDownload(),
      },
    });
    this.sessionStore = new SessionStore(
      dataDir,
      instance.config.machineKey,
      workspaceRoot,
      log,
      this.instanceService.createSessionTransport(),
    );
    this.mcpManager = new McpManager({
      settingsStore: this.settingsStore,
      builtinServerPath: path.join(context.extensionUri.fsPath, "dist", "servers", "websearch.js"),
      log,
    });
    this.skillManager = new SkillManager({
      builtinDir: path.join(context.extensionUri.fsPath, "skills"),
      userDir: path.join(dataDir, "skills"),
      projectRoots: workspaceRoot ? [workspaceRoot] : [],
      settingsStore: this.settingsStore,
      log,
    });

    this.browserBridge = new BrowserBridge({
      extensionUri: context.extensionUri,
      settingsStore: this.settingsStore,
      log,
      resolveBesideColumn: (sessionColumn) =>
        this.workspaceActions.resolveBesideColumn(sessionColumn),
      getSessionRuntime: (sessionId) =>
        this.sessionManager.listRuntimes().find((item) => item.sessionId === sessionId),
      onEnabledChanged: async () => {
        await this.capabilityService.notifyChanged();
      },
    });

    this.computerBridge = new ComputerBridge({
      settingsStore: this.settingsStore,
      globalStorageDir,
      extensionPath: context.extensionUri.fsPath,
      ...(this.modelFetch ? { fetchImpl: this.modelFetch } : {}),
      log,
      onEnabledChanged: async () => {
        await this.capabilityService.notifyChanged();
      },
      onStatusChange: () => {
        this.capabilityService.broadcast();
      },
      onNotice: (level, message) => {
        if (level === "warn") {
          void vscode.window.showWarningMessage(message);
        } else {
          this.postNotice("info", message);
        }
      },
    });

    this.officeManager = new OfficeManager({
      extensionUri: context.extensionUri,
      log,
      onAddContext: (filePath, anchor) => {
        void this.workspaceActions.addOfficeContext(filePath, anchor);
      },
    });

    this.capabilityService = new CapabilityService({
      environmentText,
      configStore: this.configStore,
      browserBridge: this.browserBridge,
      computerBridge: this.computerBridge,
      officeManager: this.officeManager,
      skillManager: this.skillManager,
      mcpManager: this.mcpManager,
      output: this.output,
      hasHistoryView: () => true,
      postSnapshot: (snapshot) => {
        this.webviewViewHost.postToSettings({ type: "capabilities_snapshot", snapshot });
      },
      refreshRuntimes: () => this.sessionManager.refreshAfterCapabilitiesChange(),
      postAvailableSkills: (skills) => {
        for (const runtime of this.sessionManager.listRuntimes()) {
          this.webviewViewHost.postToRuntime(runtime, { type: "available_skills", skills });
        }
      },
    });

    this.modelCatalogService = new ModelCatalogService({
      configStore: this.configStore,
      siwcAuthService: this.siwcAuthService,
      output: this.output,
      modelFetch: this.modelFetch,
      postProviders: (providers) => {
        this.webviewViewHost.postToSettings({ type: "providers_updated", providers });
      },
    });

    this.siwcService = new SiwcService({
      auth: this.siwcAuthService,
      catalog: this.modelCatalogService,
      output: this.output,
      postStatus: (siwc) => {
        this.webviewViewHost.postToSettings({ type: "siwc_status", siwc });
      },
      notify: (level, message) => this.postNotice(level, message),
    });

    this.quotaService = new QuotaService({
      configStore: this.configStore,
      output: this.output,
      modelFetch: this.modelFetch,
    });

    this.modelSourceService = new ModelSourceService({
      configStore: this.configStore,
      catalog: this.modelCatalogService,
      quota: this.quotaService,
      output: this.output,
      postSources: (sources) => {
        this.webviewViewHost.postToSettings({ type: "sources_updated", sources });
        for (const runtime of this.sessionManager.listRuntimes()) {
          this.webviewViewHost.postToRuntime(runtime, { type: "sources_updated", sources });
        }
      },
      postConfig: (config) => {
        this.webviewViewHost.postToSettings({ type: "config_saved", config });
        for (const runtime of this.sessionManager.listRuntimes()) {
          this.webviewViewHost.postToRuntime(runtime, { type: "config_saved", config });
        }
      },
      notify: (level, message) => this.postNotice(level, message),
      onActiveConfigChanged: (config) => {
        if (config.provider === "openai-siwc") {
          void this.siwcService.ensureModelsLoaded();
        }
        // 来源切换或联网搜索开关变化会影响工具启用状态，同步刷新各会话运行时与上下文占用
        void this.sessionManager.refreshAfterCapabilitiesChange();
        this.capabilityService.broadcast();
      },
    });

    this.speechService = new SpeechService({
      dataDir,
      distDir: path.join(context.extensionUri.fsPath, "dist"),
      configStore: this.configStore,
      log,
      ...(this.modelFetch ? { fetchImpl: this.modelFetch } : {}),
      resolveDownloadFetch: () => this.instanceService.resolveSpeechDownloadFetch(),
      chooseDirectory: async () => {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          title: "选择本地语音模型目录",
          openLabel: "选择目录",
        });
        return picked?.[0]?.fsPath;
      },
      onStatusChange: (speech) => {
        this.webviewViewHost.postToSettings({ type: "speech_status", speech });
        for (const runtime of this.sessionManager.listRuntimes()) {
          this.webviewViewHost.postToRuntime(runtime, { type: "speech_status", speech });
        }
      },
    });

    this.webviewViewHost = new WebviewViewHost({
      extensionUri: context.extensionUri,
      output: this.output,
      configStore: this.configStore,
      mcpManager: this.mcpManager,
      skillManager: this.skillManager,
      actions: {
        ensureInitialized: () => this.ensureInitialized(),
        buildSystemPrompt: (config, searchApiKey) =>
          this.capabilityService.buildSystemPrompt(config, searchApiKey),
        openSession: (id) => this.sessionManager.openSession(id),
        createNewSession: () => this.sessionManager.createNewSession(),
        deleteSession: (id) => this.sessionManager.deleteSession(id),
        renameSession: (id, title) => this.sessionManager.renameSession(id, title),
        saveSource: (input) => this.modelSourceService.saveSource(input),
        duplicateSource: (id) => this.modelSourceService.duplicateSource(id),
        deleteSource: (id) => this.modelSourceService.deleteSource(id),
        saveGlobalSettings: (input) => this.modelSourceService.saveGlobalSettings(input),
        getProviders: () => this.modelCatalogService.getProviders(),
        getSources: () => this.modelSourceService.getSources(),
        getSiwcStatus: () => this.siwcService.getStatusInfo(),
        siwcLogin: () => this.siwcService.login(),
        siwcLogout: () => this.siwcService.logout(),
        setBrowserEnabled: (enabled) => this.browserBridge.setBrowserEnabled(enabled),
        setComputerEnabled: (enabled) => this.computerBridge.setComputerEnabled(enabled),
        prepareComputerDriver: async () => {
          await this.computerBridge.prepareDriver();
        },
        openComputerPanel: () => this.openComputerPanel(),
        getSpeechStatus: () => this.speechService.getStatus(),
        startSpeechDownload: async () => {
          await this.speechService.startDownload();
        },
        cancelSpeechDownload: () => {
          this.speechService.cancelDownload();
        },
        chooseSpeechModelDir: async () => {
          await this.speechService.chooseModelDir();
        },
        resetSpeechModelDir: async () => {
          await this.speechService.resetModelDir();
        },
        setSpeechLanguage: async (language) => {
          await this.speechService.setLanguage(language);
        },
        getHttpsCertificate: async () => {
          const certPath = process.env.CODE_SERVER_TLS_CERT;
          return certPath && fs.existsSync(certPath)
            ? { available: true, fileName: "runfold-dev-cert.cer", downloadPath: "/__runfold/cert.cer" }
            : { available: false };
        },
        broadcastSessionList: () => this.sessionManager.broadcastSessionList(),
        broadcastCapabilities: () => this.capabilityService.broadcast(),
        getInstanceInfo: () => this.instanceService.getInstanceInfo(),
        saveInstanceConfig: (patch) => this.instanceService.saveInstanceConfig(patch),
        setClientToken: (token) => this.instanceService.setClientToken(token),
        regenerateServerToken: () => this.instanceService.regenerateServerToken(),
        reloadWindow: async () => {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        },
        refreshClientSync: () => this.instanceService.refreshClientSync(),
      },
    });

    // 桌面端 VS Code 的 webview 被主进程拒绝媒体权限，麦克风 / 摄像头改由扩展宿主侧无头浏览器采集
    this.mediaCaptureService = new MediaCaptureService({ log });
    this.sessionMedia = new SessionMediaController({
      viewHost: this.webviewViewHost,
      captureService: this.mediaCaptureService,
      mode: vscode.env.uiKind === vscode.UIKind.Desktop ? "extension" : "webview",
      log,
    });

    this.settingsPanelHost = new SettingsPanelHost({
      extensionUri: context.extensionUri,
      viewHost: this.webviewViewHost,
      output: this.output,
    });

    const sessionPanelHost = new SessionPanelHost({
      extensionUri: context.extensionUri,
      viewHost: this.webviewViewHost,
      callbacks: {
        onMessage: (runtime, message) => this.sessionManager.handleSessionMessage(runtime, message),
        onDispose: (runtime, panel) => this.sessionManager.handlePanelDispose(runtime, panel),
        onActive: (runtime) => this.sessionManager.handlePanelActive(runtime),
      },
    });
    this.sessionManager = new SessionManager({
      panelHost: sessionPanelHost,
      log: (line) => this.output.appendLine(line),
      getWorkspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
      configStore: this.configStore,
      sessionStore: this.sessionStore,
      skillManager: this.skillManager,
      viewHost: this.webviewViewHost,
      ensureInitialized: () => this.ensureInitialized(),
      buildCapabilities: (config, searchApiKey, sessionId) =>
        this.capabilityService.buildCapabilities(config, searchApiKey, sessionId),
      buildSystemPrompt: (config, searchApiKey) =>
        this.capabilityService.buildSystemPrompt(config, searchApiKey),
      buildSystemPromptFromCapabilities: (capabilities) =>
        this.capabilityService.buildSystemPromptFromCapabilities(capabilities),
      runPrompt: (runtime, text, images, contexts, requestId) =>
        this.promptRunner.run(runtime, text, images, contexts, requestId),
      openContext: (runtime, contextItem) =>
        this.workspaceActions.openContext(runtime, contextItem),
      openUrl: (runtime, url) => this.workspaceActions.openUrlInSimpleBrowser(runtime, url),
      exportHtml: (runtime, bodyHtml) => this.htmlExporter.export(runtime, bodyHtml),
      closeBrowserSession: (sessionId) => this.browserBridge.closeBrowserSession(sessionId),
      computerManager: this.computerBridge.computerManager,
      getSources: () => this.modelSourceService.getSources(),
      activateSource: (id) => this.modelSourceService.activateSource(id),
      getSpeechStatus: () => this.speechService.getStatus(),
      transcribeAudio: (runtime, requestId, pcmBase64, sampleRate) =>
        this.transcribeAudio(runtime, requestId, pcmBase64, sampleRate),
      media: this.sessionMedia,
    });

    this.workspaceActions = new WorkspaceActions({
      output: this.output,
      ensureContextRuntime: () => this.sessionManager.ensureContextRuntime(),
      postContext: (runtime, contextItem) =>
        this.sessionManager.postContext(runtime, contextItem),
      officeManager: this.officeManager,
    });

    this.htmlExporter = new HtmlExporter({
      extensionUri: context.extensionUri,
      output: this.output,
      viewHost: this.webviewViewHost,
    });

    this.promptRunner = new PromptRunner({
      ensureInitialized: () => this.ensureInitialized(),
      configStore: this.configStore,
      sessionStore: this.sessionStore,
      skillManager: this.skillManager,
      log: (line) => this.output.appendLine(line),
      emitAgentEvent: (runtime, event) =>
        this.webviewViewHost.postToRuntime(runtime, { type: "agent_event", event }),
      notify: (runtime, level, message) =>
        this.webviewViewHost.postToRuntime(runtime, { type: "notice", level, message }),
      rejectPrompt: (runtime, rejection) =>
        this.webviewViewHost.postToRuntime(runtime, { type: "prompt_rejected", ...rejection }),
      emitContextUsage: (runtime, usage) =>
        this.webviewViewHost.postToRuntime(runtime, { type: "context_usage", usage }),
      onSessionsChanged: () => this.sessionManager.broadcastSessionList(),
      onRunReleased: (runtime) => this.sessionManager.releaseRuntime(runtime),
      createHost: ({ runtime, config, apiKey }) =>
        new VsCodeAgentHost(
          (request, options) =>
            this.sessionManager.authorize(runtime, request, {
              config,
              ...(apiKey ? { apiKey } : {}),
              ...(options?.signal ? { signal: options.signal } : {}),
              siwcTokenProvider: () => this.siwcAuthService.getAccessToken(),
              ...(this.modelFetch ? { modelFetch: this.modelFetch } : {}),
            }),
          (request) => this.sessionManager.requestApproval(runtime, request),
          (request) => this.sessionManager.requestQuestion(runtime, request),
          this.output,
          (dataUrl, name) => this.sessionManager.normalizeImageForModel(runtime, dataUrl, name),
        ),
      buildCapabilities: (config, searchApiKey, sessionId) =>
        this.capabilityService.buildCapabilities(config, searchApiKey, sessionId),
      buildSystemPromptFromCapabilities: (capabilities) =>
        this.capabilityService.buildSystemPromptFromCapabilities(capabilities),
      refreshQuota: () => this.modelSourceService.refreshQuotas(),
      siwcTokenProvider: () => this.siwcAuthService.getAccessToken(),
      modelFetch: this.modelFetch,
    });

    this.instanceService.setOnClientRefreshed(() => this.reloadAfterClientSync());
    this.mcpManager.onDidChange(() => {
      void this.capabilityService.notifyChanged();
    });
    this.skillManager.onDidChange(() => {
      void this.capabilityService.notifyChanged();
      this.capabilityService.broadcastAvailableSkills();
    });
  }

  dispose(): void {
    this.settingsPanelHost?.dispose();
    this.sessionMedia.dispose();
    this.mediaCaptureService.dispose();
    this.speechService.dispose();
    void this.mcpManager.dispose();
    this.browserBridge.dispose();
    this.computerBridge.dispose();
    this.officeManager.dispose();
    void this.instanceService.dispose().catch(() => undefined);
  }

  /** 执行本地语音转写并把结果（或错误）回发给发起请求的会话面板 */
  private async transcribeAudio(
    runtime: SessionRuntime,
    requestId: string,
    pcmBase64: string,
    sampleRate: number,
  ): Promise<void> {
    try {
      const { text } = await this.speechService.transcribe({ pcmBase64, sampleRate });
      this.webviewViewHost.postToRuntime(runtime, { type: "transcribe_result", requestId, text });
    } catch (error) {
      this.webviewViewHost.postToRuntime(runtime, {
        type: "transcribe_result",
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async restoreCopilotChatOnStartup(): Promise<void> {
    const legacyDisabled = await this.configStore.consumeLegacyCopilotChatPreference();
    if (!legacyDisabled) {
      return;
    }
    const configuration = vscode.workspace.getConfiguration();
    if (configuration.inspect<boolean>(DISABLE_AI_FEATURES_SETTING)?.globalValue === true) {
      await configuration.update(
        DISABLE_AI_FEATURES_SETTING,
        false,
        vscode.ConfigurationTarget.Global,
      );
      this.output.appendLine(`[config] ${DISABLE_AI_FEATURES_SETTING}=false（已恢复 Copilot Chat）`);
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initStorage().catch((error) => {
        this.output.appendLine(
          `[storage] 初始化存储失败：${error instanceof Error ? error.message : String(error)}`,
        );
        this.initPromise = undefined;
      });
    }
    await this.initPromise;
  }

  private async initStorage(): Promise<void> {
    await this.instanceService.initialize();
    await this.sessionStore.init();
    await Promise.all([this.skillManager.init(), this.mcpManager.init()]);
    await this.browserBridge.init();
    await this.computerBridge.init();
    this.sessionManager.broadcastSessionList();
    this.capabilityService.broadcast();
    void this.modelCatalogService.refreshConfiguredProviderModels().catch(() => undefined);
    void this.siwcService.ensureModelsLoaded().catch(() => undefined);
  }

  /** 客户端配置 / 技能刷新后让各 store 重新加载并刷新界面 */
  private async reloadAfterClientSync(): Promise<void> {
    await this.sessionStore.init();
    await this.skillManager.refresh();
    await this.mcpManager.refresh();
    await this.browserBridge.reload();
    await this.computerBridge.reload();
    try {
      const { config, apiKey, searchApiKey } = await this.configStore.load();
      const publicConfig = toPublicConfig(config, apiKey, searchApiKey);
      this.webviewViewHost.postToSettings({ type: "config_saved", config: publicConfig });
      for (const runtime of this.sessionManager.listRuntimes()) {
        this.webviewViewHost.postToRuntime(runtime, { type: "config_saved", config: publicConfig });
      }
      const sources = await this.modelSourceService.getSources();
      this.webviewViewHost.postToSettings({ type: "sources_updated", sources });
      for (const runtime of this.sessionManager.listRuntimes()) {
        this.webviewViewHost.postToRuntime(runtime, { type: "sources_updated", sources });
      }
      await this.sessionManager.refreshAfterCapabilitiesChange();
      await this.speechService.refreshStatus();
      void this.modelCatalogService.refreshConfiguredProviderModels().catch(() => undefined);
      void this.siwcService.ensureModelsLoaded().catch(() => undefined);
    } catch (error) {
      this.output.appendLine(
        `[sync] 刷新界面配置失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.sessionManager.broadcastSessionList();
    this.capabilityService.broadcast();
  }

  /** 激活时调用：服务器模式立即启动 HTTP 服务，客户端模式立即连接同步；本地模式保持懒初始化 */
  async startup(): Promise<void> {
    if (this.instanceService.isLocalMode()) {
      return;
    }
    await this.ensureInitialized();
  }

  async createNewSession(): Promise<void> {
    await this.sessionManager.createNewSession();
  }

  /** 在编辑器区打开设置面板（命令面板或视图标题栏齿轮触发） */
  async openSettings(): Promise<void> {
    this.settingsPanelHost?.open();
  }

  async reviveSessionPanel(panel: vscode.WebviewPanel, sessionId: string): Promise<void> {
    await this.sessionManager.reviveSessionPanel(panel, sessionId);
  }

  registerOfficeCustomEditors(): vscode.Disposable[] {
    return this.officeManager.registerCustomEditors();
  }

  reviveBrowserPanel(panel: vscode.WebviewPanel, sessionId: string): void {
    this.browserBridge.reviveBrowserPanel(panel, sessionId);
  }

  async openManualBrowser(): Promise<void> {
    await this.ensureInitialized();
    await this.browserBridge.openManualBrowser();
  }

  async openComputerPanel(): Promise<void> {
    await this.ensureInitialized();
    this.computerBridge.openComputerPanel();
  }

  reviveComputerPanel(panel: vscode.WebviewPanel): void {
    this.computerBridge.reviveComputerPanel(panel);
  }

  async addFileContext(uri?: vscode.Uri): Promise<void> {
    await this.workspaceActions.addFileContext(uri);
  }

  async addSelectionContext(): Promise<void> {
    await this.workspaceActions.addSelectionContext();
  }

  /** 向设置界面与所有会话面板广播通知 */
  private postNotice(level: "info" | "error", message: string): void {
    this.webviewViewHost.postToSettings({ type: "notice", level, message });
    for (const runtime of this.sessionManager.listRuntimes()) {
      this.webviewViewHost.postToRuntime(runtime, { type: "notice", level, message });
    }
  }
}
