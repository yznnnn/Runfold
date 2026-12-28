import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { createProxyFetch } from "@runfold/llm";
import { BrowserBridge } from "./browser/bridge";
import { ConfigStore } from "./config-store";
import { HtmlExporter } from "./export-html";
import { describeRuntimeEnvironment } from "./host";
import { loadOrCreateInstanceConfig } from "./instance-config.ts";
import { McpManager } from "./mcp/manager";
import { describeProxyUrl, resolveNetworkProxy } from "./network-proxy";
import { OfficeManager } from "./office/manager";
import { CapabilityService } from "./services/capability-service";
import { ModelCatalogService } from "./services/model-catalog-service";
import { ModelSourceService } from "./services/model-source-service";
import { QuotaService } from "./services/quota-service";
import { SiwcService } from "./services/siwc-service";
import { PromptRunner, SessionManager, SessionStore, type SessionRuntime } from "./session";
import { SettingsStore } from "./settings-store.ts";
import { SpeechService } from "./speech/speech-service";
import { SiwcAuthService } from "./siwc-auth-service";
import { SkillManager } from "./skills/manager";
import { HISTORY_VIEW_TYPE, WebviewViewHost } from "./webview-view-host";
import { WorkspaceActions } from "./workspace-actions";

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
  readonly webviewViewHost: WebviewViewHost;
  private readonly sessionManager: SessionManager;
  private readonly promptRunner: PromptRunner;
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
    const instance = loadOrCreateInstanceConfig(context.globalStorageUri.fsPath, log);
    const dataDir = instance.dataDir;
    log(
      `[storage] 当前模式 ${instance.config.mode}，数据目录 ${dataDir}，机器标识 ${instance.config.machineKey}`,
    );
    this.settingsStore = new SettingsStore(context, log, dataDir);
    this.configStore = new ConfigStore(this.settingsStore);
    this.siwcAuthService = new SiwcAuthService({
      settingsStore: this.settingsStore,
      log,
      fetch: this.modelFetch,
    });
    this.sessionStore = new SessionStore(dataDir, instance.config.machineKey, workspaceRoot, log);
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
      officeManager: this.officeManager,
      skillManager: this.skillManager,
      mcpManager: this.mcpManager,
      output: this.output,
      hasHistoryView: () => this.webviewViewHost.hasView("history"),
      postSnapshot: (snapshot) => {
        this.webviewViewHost.post("history", { type: "capabilities_snapshot", snapshot });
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
        this.webviewViewHost.post("history", { type: "providers_updated", providers });
      },
    });

    this.siwcService = new SiwcService({
      auth: this.siwcAuthService,
      catalog: this.modelCatalogService,
      output: this.output,
      postStatus: (siwc) => {
        this.webviewViewHost.post("history", { type: "siwc_status", siwc });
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
        this.webviewViewHost.post("history", { type: "sources_updated", sources });
        for (const runtime of this.sessionManager.listRuntimes()) {
          this.webviewViewHost.postToRuntime(runtime, { type: "sources_updated", sources });
        }
      },
      postConfig: (config) => {
        this.webviewViewHost.post("history", { type: "config_saved", config });
        for (const runtime of this.sessionManager.listRuntimes()) {
          this.webviewViewHost.postToRuntime(runtime, { type: "config_saved", config });
        }
      },
      notify: (level, message) => this.postNotice(level, message),
      onActiveConfigChanged: (config) => {
        if (config.provider === "openai-siwc") {
          void this.siwcService.ensureModelsLoaded();
        }
        // 来源切换或联网搜索开关变化会影响工具启用状态，同步刷新能力快照
        this.capabilityService.broadcast();
      },
    });

    this.speechService = new SpeechService({
      dataDir,
      distDir: path.join(context.extensionUri.fsPath, "dist"),
      configStore: this.configStore,
      log,
      ...(this.modelFetch ? { fetchImpl: this.modelFetch } : {}),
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
        this.webviewViewHost.post("history", { type: "speech_status", speech });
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
      },
    });

    this.sessionManager = new SessionManager({
      extensionUri: context.extensionUri,
      output: this.output,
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
      runPrompt: (runtime, text, images, contexts) =>
        this.promptRunner.run(runtime, text, images, contexts),
      openContext: (runtime, contextItem) =>
        this.workspaceActions.openContext(runtime, contextItem),
      openUrl: (runtime, url) => this.workspaceActions.openUrlInSimpleBrowser(runtime, url),
      exportHtml: (runtime, bodyHtml) => this.htmlExporter.export(runtime, bodyHtml),
      closeBrowserSession: (sessionId) => this.browserBridge.closeBrowserSession(sessionId),
      getSources: () => this.modelSourceService.getSources(),
      activateSource: (id) => this.modelSourceService.activateSource(id),
      getSpeechStatus: () => this.speechService.getStatus(),
      transcribeAudio: (runtime, requestId, pcmBase64, sampleRate) =>
        this.transcribeAudio(runtime, requestId, pcmBase64, sampleRate),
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
      output: this.output,
      ensureInitialized: () => this.ensureInitialized(),
      configStore: this.configStore,
      sessionStore: this.sessionStore,
      skillManager: this.skillManager,
      viewHost: this.webviewViewHost,
      sessionManager: this.sessionManager,
      buildCapabilities: (config, searchApiKey, sessionId) =>
        this.capabilityService.buildCapabilities(config, searchApiKey, sessionId),
      buildSystemPromptFromCapabilities: (capabilities) =>
        this.capabilityService.buildSystemPromptFromCapabilities(capabilities),
      refreshQuota: () => this.modelSourceService.refreshQuotas(),
      siwcTokenProvider: () => this.siwcAuthService.getAccessToken(),
      modelFetch: this.modelFetch,
    });

    this.mcpManager.onDidChange(() => {
      void this.capabilityService.notifyChanged();
    });
    this.skillManager.onDidChange(() => {
      void this.capabilityService.notifyChanged();
      this.capabilityService.broadcastAvailableSkills();
    });
  }

  dispose(): void {
    this.speechService.dispose();
    void this.mcpManager.dispose();
    this.browserBridge.dispose();
    this.officeManager.dispose();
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
    await this.sessionStore.init();
    await Promise.all([this.skillManager.init(), this.mcpManager.init()]);
    await this.browserBridge.init();
    this.sessionManager.broadcastSessionList();
    this.capabilityService.broadcast();
    void this.modelCatalogService.refreshConfiguredProviderModels().catch(() => undefined);
    void this.siwcService.ensureModelsLoaded().catch(() => undefined);
  }

  async createNewSession(): Promise<void> {
    await this.sessionManager.createNewSession();
  }

  /** 打开侧栏内的设置抽屉（命令面板或视图标题栏齿轮触发） */
  async openSettings(): Promise<void> {
    void vscode.commands
      .executeCommand(`${HISTORY_VIEW_TYPE}.focus`)
      .then(undefined, () => undefined);
    this.webviewViewHost.requestOpenSettings();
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

  async addFileContext(uri?: vscode.Uri): Promise<void> {
    await this.workspaceActions.addFileContext(uri);
  }

  async addSelectionContext(): Promise<void> {
    await this.workspaceActions.addSelectionContext();
  }

  /** 向设置界面与所有会话面板广播通知 */
  private postNotice(level: "info" | "error", message: string): void {
    this.webviewViewHost.post("history", { type: "notice", level, message });
    for (const runtime of this.sessionManager.listRuntimes()) {
      this.webviewViewHost.postToRuntime(runtime, { type: "notice", level, message });
    }
  }
}
