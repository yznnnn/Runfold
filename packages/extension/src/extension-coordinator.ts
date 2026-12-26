import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildDefaultSystemPrompt,
  type AgentConfig,
  type Capability,
} from "@native-agent/agent-core";
import {
  buildModelParamFields,
  createProxyFetch,
  fetchProviderModels,
  fetchProviderQuota,
  findProviderPreset,
  listProviderPresets,
  normalizeModelParams,
  resolveProviderPreset,
  type ModelMetadata,
  type ProtocolId,
  type SiwcStatus,
} from "@native-agent/llm";
import type {
  ModelOptionInfo,
  ModelSourceInfo,
  ProviderPresetInfo,
  SaveGlobalSettingsInput,
  SaveSourceInput,
  SiwcStatusInfo,
} from "@native-agent/protocol";
import { fetchProviderBalance } from "./balance";
import { BrowserBridge } from "./browser/bridge";
import { ConfigStore, toPublicConfig } from "./config-store";
import { HtmlExporter } from "./export-html";
import { describeRuntimeEnvironment } from "./host";
import { McpManager } from "./mcp/manager";
import { describeProxyUrl, resolveNetworkProxy } from "./network-proxy";
import { PromptRunner, SessionManager, SessionStore } from "./session";
import { SiwcAuthService } from "./siwc-auth-service";
import { formatQuotaSnapshot, formatSourceBalance } from "./source-quota";
import { SkillManager } from "./skills/manager";
import { assembleCapabilities, type CapabilityResolutionContext } from "./tools/index";
import { buildToolInventory } from "./tools/inventory";
import { HISTORY_VIEW_TYPE, WebviewViewHost } from "./webview-view-host";
import { WorkspaceActions } from "./workspace-actions";

const DISABLE_AI_FEATURES_SETTING = "chat.disableAIFeatures";

/**
 * 扩展宿主侧组合根：装配存储、能力管理器与会话/运行/视图模块，
 * 负责初始化流程、能力广播、配置保存与余额刷新等跨模块协调。
 */
export class ExtensionCoordinator {
  private readonly environmentText: string;
  private readonly configStore: ConfigStore;
  private readonly siwcAuthService: SiwcAuthService;
  private siwcModels: ModelMetadata[] = [];
  private siwcModelsLoading?: Promise<void>;
  /** 按厂商 id 缓存的动态模型列表（GET /models），与静态目录合并后用于设置界面 */
  private readonly providerModels = new Map<string, ModelMetadata[]>();
  private readonly providerModelsSeq = new Map<string, number>();
  /** 按来源 id 缓存的剩余额度摘要 */
  private readonly sourceQuotas = new Map<string, string>();
  private sourceQuotaSeq = 0;
  private readonly sessionStore: SessionStore;
  private readonly mcpManager: McpManager;
  private readonly skillManager: SkillManager;
  private readonly browserBridge: BrowserBridge;
  private readonly workspaceActions: WorkspaceActions;
  private readonly htmlExporter: HtmlExporter;
  /** 检测到代理时经代理转发的 fetch，供模型请求、SIWC OAuth 与模型列表复用 */
  private readonly modelFetch?: typeof fetch;
  readonly webviewViewHost: WebviewViewHost;
  private readonly sessionManager: SessionManager;
  private readonly promptRunner: PromptRunner;
  private capabilitySeq = 0;
  private initPromise?: Promise<void>;

  constructor(
    context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {
    const log = (line: string): void => {
      this.output.appendLine(line);
    };
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    this.environmentText = describeRuntimeEnvironment(workspaceRoot);
    const proxyUrl = resolveNetworkProxy({
      httpProxySetting: vscode.workspace.getConfiguration("http").get<string>("proxy"),
    });
    this.modelFetch = proxyUrl ? createProxyFetch(proxyUrl) : undefined;
    if (proxyUrl) {
      log(`[network] 检测到网络代理 ${describeProxyUrl(proxyUrl)}，模型请求与 ChatGPT 登录将经由代理`);
    }
    this.configStore = new ConfigStore(context, log);
    this.siwcAuthService = new SiwcAuthService({
      dataDir: context.globalStorageUri.fsPath,
      log,
      fetch: this.modelFetch,
    });
    this.sessionStore = new SessionStore(context.globalStorageUri.fsPath, workspaceRoot, log);
    this.mcpManager = new McpManager({
      dataDir: context.globalStorageUri.fsPath,
      builtinServerPath: path.join(context.extensionUri.fsPath, "dist", "servers", "websearch.js"),
      log,
    });
    this.skillManager = new SkillManager({
      builtinDir: path.join(context.extensionUri.fsPath, "skills"),
      userDir: path.join(context.globalStorageUri.fsPath, "skills"),
      projectRoots: workspaceRoot ? [workspaceRoot] : [],
      stateFilePath: path.join(context.globalStorageUri.fsPath, "skills.json"),
      log,
    });

    this.browserBridge = new BrowserBridge({
      extensionUri: context.extensionUri,
      dataDir: context.globalStorageUri.fsPath,
      log,
      resolveBesideColumn: (sessionColumn) =>
        this.workspaceActions.resolveBesideColumn(sessionColumn),
      getSessionRuntime: (sessionId) =>
        this.sessionManager.listRuntimes().find((item) => item.sessionId === sessionId),
      onEnabledChanged: async () => {
        await this.refreshRuntimesAfterCapabilitiesChange();
        this.broadcastCapabilities();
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
        buildSystemPrompt: (config, apiKey, searchApiKey) =>
          this.buildSystemPrompt(config, apiKey, searchApiKey),
        openSession: (id) => this.sessionManager.openSession(id),
        createNewSession: () => this.sessionManager.createNewSession(),
        deleteSession: (id) => this.sessionManager.deleteSession(id),
        renameSession: (id, title) => this.sessionManager.renameSession(id, title),
        saveSource: (input) => this.saveSource(input),
        duplicateSource: (id) => this.duplicateSource(id),
        deleteSource: (id) => this.deleteSource(id),
        saveGlobalSettings: (input) => this.saveGlobalSettings(input),
        getProviders: () => this.getProviders(),
        getSources: () => this.getSources(),
        getSiwcStatus: () => this.getSiwcStatusInfo(),
        siwcLogin: () => this.handleSiwcLogin(),
        siwcLogout: () => this.handleSiwcLogout(),
        setBrowserEnabled: (enabled) => this.browserBridge.setBrowserEnabled(enabled),
        broadcastSessionList: () => this.sessionManager.broadcastSessionList(),
        broadcastCapabilities: () => this.broadcastCapabilities(),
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
      buildCapabilities: (config, apiKey, searchApiKey, sessionId) =>
        this.buildCapabilities(config, apiKey, searchApiKey, sessionId),
      buildSystemPrompt: (config, apiKey, searchApiKey) =>
        this.buildSystemPrompt(config, apiKey, searchApiKey),
      buildSystemPromptFromCapabilities: (capabilities) =>
        this.buildSystemPromptFromCapabilities(capabilities),
      runPrompt: (runtime, text, images, contexts) =>
        this.promptRunner.run(runtime, text, images, contexts),
      openContext: (runtime, contextItem) =>
        this.workspaceActions.openContext(runtime, contextItem),
      openUrl: (runtime, url) => this.workspaceActions.openUrlInSimpleBrowser(runtime, url),
      exportHtml: (runtime, bodyHtml) => this.htmlExporter.export(runtime, bodyHtml),
      closeBrowserSession: (sessionId) => this.browserBridge.closeBrowserSession(sessionId),
      getSources: () => this.getSources(),
      activateSource: (id) => this.activateSource(id),
    });

    this.workspaceActions = new WorkspaceActions({
      output: this.output,
      ensureContextRuntime: () => this.sessionManager.ensureContextRuntime(),
      postContext: (runtime, contextItem) =>
        this.sessionManager.postContext(runtime, contextItem),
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
      buildCapabilities: (config, apiKey, searchApiKey, sessionId) =>
        this.buildCapabilities(config, apiKey, searchApiKey, sessionId),
      buildSystemPromptFromCapabilities: (capabilities) =>
        this.buildSystemPromptFromCapabilities(capabilities),
      refreshQuota: () => this.refreshSourceQuotas(),
      siwcTokenProvider: () => this.siwcAuthService.getAccessToken(),
      modelFetch: this.modelFetch,
    });

    this.mcpManager.onDidChange(() => {
      void this.refreshRuntimesAfterCapabilitiesChange();
      this.broadcastCapabilities();
    });
    this.skillManager.onDidChange(() => {
      void this.refreshRuntimesAfterCapabilitiesChange();
      this.broadcastCapabilities();
      this.broadcastAvailableSkills();
    });
  }

  /** 构建能力解析上下文：运行时装配与工具清单共用，保证判断规则只有一份 */
  private createCapabilityContext(
    config: AgentConfig,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): CapabilityResolutionContext {
    return {
      config,
      searchApiKey,
      sessionId,
      browserEnabled: this.browserBridge.isEnabled(),
      browserManager: this.browserBridge.browserManager,
      ensureBrowserPanel: (id) => this.browserBridge.ensureBrowserPanel(id),
      skillManager: this.skillManager,
      mcpManager: this.mcpManager,
      log: (line) => {
        this.output.appendLine(line);
      },
    };
  }

  /** 装配当前配置下启用的能力：按能力组顺序收集工具与提示词片段 */
  private buildCapabilities(
    config: AgentConfig,
    _apiKey: string | undefined,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[] {
    return assembleCapabilities(this.createCapabilityContext(config, searchApiKey, sessionId));
  }

  private buildSystemPrompt(
    config: AgentConfig,
    apiKey?: string,
    searchApiKey?: string,
  ): string {
    return this.buildSystemPromptFromCapabilities(
      this.buildCapabilities(config, apiKey, searchApiKey),
    );
  }

  private buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string {
    return buildDefaultSystemPrompt({
      environment: this.environmentText,
      capabilities,
    });
  }

  private async refreshRuntimesAfterCapabilitiesChange(): Promise<void> {
    await this.sessionManager.refreshAfterCapabilitiesChange();
  }

  private broadcastCapabilities(): void {
    void this.postCapabilitiesSnapshot();
  }

  private async postCapabilitiesSnapshot(): Promise<void> {
    if (!this.webviewViewHost.hasView("history")) {
      return;
    }
    const seq = ++this.capabilitySeq;
    const { config, searchApiKey } = await this.configStore.load();
    if (seq !== this.capabilitySeq || !this.webviewViewHost.hasView("history")) {
      return;
    }
    const browserRuntime = this.browserBridge.browserManager.describe();
    const browserEnabled = this.browserBridge.isEnabled();
    this.webviewViewHost.post("history", {
      type: "capabilities_snapshot",
      snapshot: {
        mcpServers: this.mcpManager.getSnapshot(),
        mcpConfigJson: this.mcpManager.getCustomConfigJson(),
        skills: this.skillManager.getSnapshot(),
        skillDirs: this.skillManager.getDirectories(),
        browser: {
          enabled: browserEnabled,
          available: browserRuntime.available,
          ...(browserRuntime.browserName ? { browserName: browserRuntime.browserName } : {}),
          ...(browserRuntime.executablePath
            ? { executablePath: browserRuntime.executablePath }
            : {}),
          activeSessions: browserRuntime.activeSessions,
          ...(browserRuntime.error ? { error: browserRuntime.error } : {}),
        },
        tools: buildToolInventory({
          ...this.createCapabilityContext(config, searchApiKey),
          browserAvailable: browserRuntime.available,
          ...(browserRuntime.error ? { browserError: browserRuntime.error } : {}),
        }),
      },
    });
  }

  private broadcastAvailableSkills(): void {
    const skills = this.skillManager.getPromptSkills();
    for (const runtime of this.sessionManager.listRuntimes()) {
      this.webviewViewHost.postToRuntime(runtime, { type: "available_skills", skills });
    }
  }

  dispose(): void {
    void this.mcpManager.dispose();
    this.browserBridge.dispose();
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
    this.broadcastCapabilities();
    void this.refreshConfiguredProviderModels().catch(() => undefined);
    void this.siwcAuthService
      .getStatus()
      .then((status) => {
        if (status.loggedIn && this.siwcModels.length === 0) {
          return this.refreshSiwcModels();
        }
        return undefined;
      })
      .catch(() => undefined);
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

  /** 设置界面读取厂商预设时顺带异步刷新已配置来源的模型列表，无需用户手动触发 */
  private getProviders(): readonly ProviderPresetInfo[] {
    void this.refreshConfiguredProviderModels().catch(() => undefined);
    return this.buildProviderPresets();
  }

  private async refreshConfiguredProviderModels(): Promise<void> {
    const entries = await this.configStore.loadResolvedSources();
    const seen = new Set<string>();
    for (const entry of entries) {
      const preset = findProviderPreset(entry.provider);
      if (!preset?.modelsApi || preset.auth === "siwc" || !entry.apiKey) {
        continue;
      }
      if (seen.has(preset.id)) {
        continue;
      }
      seen.add(preset.id);
      void this.refreshProviderModels(preset.id, entry.baseUrl, entry.apiKey);
    }
  }

  /** 为模型附加该模型支持的可调参数定义（按协议与元数据生成） */
  private decorateModel(providerId: string, protocol: ProtocolId, model: ModelMetadata): ModelOptionInfo {
    return {
      ...model,
      paramFields: buildModelParamFields(providerId, protocol, model),
    };
  }

  private buildProviderPresets(): readonly ProviderPresetInfo[] {
    return listProviderPresets().map((preset) => {
      const dynamicModels = this.providerModels.get(preset.id);
      const models = dynamicModels && dynamicModels.length > 0
        ? [
            ...dynamicModels,
            ...preset.models.filter(
              (model) => !dynamicModels.some((dynamic) => dynamic.id === model.id),
            ),
          ]
        : [...preset.models];
      return {
        ...preset,
        models: models.map((model) => this.decorateModel(preset.id, preset.protocol, model)),
      };
    });
  }

  /** 拉取厂商动态模型列表并推送到设置界面；未配置 API Key 或预设无列表接口时跳过 */
  private async refreshProviderModels(
    provider: string,
    baseUrl: string,
    apiKey: string | undefined,
  ): Promise<void> {
    const preset = findProviderPreset(provider);
    if (!preset?.modelsApi || preset.auth === "siwc") {
      return;
    }
    const key = apiKey?.trim();
    if (!key) {
      return;
    }
    const providerId = preset.id;
    const seq = (this.providerModelsSeq.get(providerId) ?? 0) + 1;
    this.providerModelsSeq.set(providerId, seq);
    try {
      const models = await fetchProviderModels(
        { provider: preset.id, baseUrl },
        key,
        this.modelFetch ? { fetchImpl: this.modelFetch } : undefined,
      );
      if (this.providerModelsSeq.get(providerId) !== seq) {
        return;
      }
      this.providerModels.set(providerId, models);
      this.output.appendLine(
        `[models] 已获取 ${preset.label} 模型列表 ${models.length} 个${models.length > 0 ? `：${models.map((model) => model.id).join(", ")}` : ""}`,
      );
      this.webviewViewHost.post("history", {
        type: "providers_updated",
        providers: this.buildProviderPresets(),
      });
    } catch (error) {
      this.output.appendLine(
        `[models] 获取 ${preset.label} 模型列表失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private modelsForProviderPreset(preset: ReturnType<typeof resolveProviderPreset>): ModelMetadata[] {
    const dynamicModels =
      preset.auth === "siwc"
        ? this.siwcModels
        : (this.providerModels.get(preset.id) ?? []);
    if (dynamicModels.length === 0) {
      return [...preset.models];
    }
    const seen = new Set(dynamicModels.map((model) => model.id));
    return [...dynamicModels, ...preset.models.filter((model) => !seen.has(model.id))];
  }

  private async getSiwcStatusInfo(): Promise<SiwcStatusInfo> {
    try {
      const status = await this.siwcAuthService.getStatus();
      if (status.loggedIn && this.siwcModels.length === 0) {
        void this.refreshSiwcModels();
      }
      return this.buildSiwcStatusInfo(status);
    } catch (error) {
      this.output.appendLine(
        `[siwc] 读取登录状态失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return { loggedIn: false, pending: false };
    }
  }

  private buildSiwcStatusInfo(status: SiwcStatus): SiwcStatusInfo {
    return {
      ...status,
      ...(status.loggedIn && this.siwcModels.length > 0
        ? {
            models: this.siwcModels.map((model) =>
              this.decorateModel("openai-siwc", "openai-responses", model),
            ),
          }
        : {}),
    };
  }

  private async postSiwcStatus(status?: SiwcStatus): Promise<void> {
    const current = status ?? (await this.siwcAuthService.getStatus());
    this.webviewViewHost.post("history", {
      type: "siwc_status",
      siwc: this.buildSiwcStatusInfo(current),
    });
  }

  /** 拉取当前 ChatGPT 账号可用模型列表并推送到设置界面 */
  private refreshSiwcModels(): Promise<void> {
    if (this.siwcModelsLoading) {
      return this.siwcModelsLoading;
    }
    const task = (async () => {
      try {
        const { config } = await this.configStore.load();
        const baseUrl = config.provider === "openai-siwc" ? config.baseUrl : "";
        const models = await this.siwcAuthService.listModels(baseUrl);
        this.siwcModels = models;
        this.output.appendLine(
          `[siwc] 已获取可用模型 ${models.length} 个${models.length > 0 ? `：${models.map((model) => model.id).join(", ")}` : ""}`,
        );
        await this.postSiwcStatus();
      } catch (error) {
        this.output.appendLine(
          `[siwc] 获取模型列表失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })().finally(() => {
      if (this.siwcModelsLoading === task) {
        this.siwcModelsLoading = undefined;
      }
    });
    this.siwcModelsLoading = task;
    return task;
  }

  private async handleSiwcLogin(): Promise<void> {
    try {
      const current = await this.siwcAuthService.getStatus();
      if (!current.loggedIn) {
        await this.postSiwcStatus({ ...current, pending: true });
      }
      const status = await this.siwcAuthService.login();
      this.output.appendLine(
        `[siwc] 登录完成 email=${status.email ?? "unknown"} planEnabled=${status.planEnabled === true}`,
      );
      this.siwcModels = [];
      await this.postSiwcStatus(status);
      if (!status.planEnabled) {
        this.webviewViewHost.post("history", {
          type: "notice",
          level: "error",
          message:
            "已登录 ChatGPT，但授权未包含使用订阅额度的权限（chatgpt.tokens.use.direct）。请在 ChatGPT 设置中允许该应用使用订阅额度后重新登录并同意授权。",
        });
      } else {
        this.webviewViewHost.post("history", {
          type: "notice",
          level: "info",
          message: `已登录 ChatGPT${status.email ? `：${status.email}` : ""}`,
        });
      }
      void this.refreshSiwcModels();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[siwc] 登录失败：${message}`);
      await this.postSiwcStatus().catch(() => undefined);
      this.webviewViewHost.post("history", {
        type: "notice",
        level: "error",
        message: `ChatGPT 登录失败：${message}`,
      });
    }
  }

  private async handleSiwcLogout(): Promise<void> {
    try {
      await this.siwcAuthService.logout();
      this.siwcModels = [];
      this.output.appendLine("[siwc] 已退出 ChatGPT 登录");
      await this.postSiwcStatus();
      this.webviewViewHost.post("history", {
        type: "notice",
        level: "info",
        message: "已退出 ChatGPT 登录",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[siwc] 退出登录失败：${message}`);
      await this.postSiwcStatus().catch(() => undefined);
      this.webviewViewHost.post("history", {
        type: "notice",
        level: "error",
        message: `退出 ChatGPT 登录失败：${message}`,
      });
    }
  }

  private async saveSource(input: SaveSourceInput): Promise<void> {
    try {
      const sources = await this.configStore.listSources();
      const existing = input.id ? sources.find((item) => item.id === input.id) : undefined;
      const preset = resolveProviderPreset(input.provider);
      const providerChanged = Boolean(existing && existing.provider !== preset.id);
      const model =
        input.model?.trim() ||
        (existing && !providerChanged ? existing.model : preset.defaultModel || "gpt-4o-mini");
      const modelMeta =
        this.modelsForProviderPreset(preset).find((item) => item.id === model) ??
        ({
          id: model,
          contextWindow:
            existing && !providerChanged ? existing.contextWindow : preset.defaultContextWindow,
          supportsVision:
            existing && !providerChanged ? existing.supportsVision : preset.defaultSupportsVision,
        } as ModelMetadata);
      const supportsVision = modelMeta.supportsVision;
      const contextWindow = modelMeta.contextWindow;
      const paramFields = buildModelParamFields(preset.id, preset.protocol, modelMeta);
      const params = normalizeModelParams(paramFields, input.params);
      const saved = await this.configStore.saveSource({
        ...input,
        model,
        supportsVision,
        contextWindow,
        params,
      });
      this.output.appendLine(
        `[config] 已保存模型来源：${saved.source.name}（${saved.source.provider}/${saved.source.model}，视觉=${saved.source.supportsVision}，上下文=${saved.source.contextWindow}）`,
      );
      await this.broadcastSources();
      if (saved.source.active) {
        await this.broadcastActiveConfig();
      }
      void this.refreshProviderModels(saved.source.provider, saved.source.baseUrl, saved.apiKey);
      this.postConfigNotice("info", input.id ? `来源已保存：${saved.source.name}` : `已添加来源并设为当前：${saved.source.name}`);
    } catch (error) {
      this.reportConfigError("保存来源失败", error);
    }
  }

  private async activateSource(id: string): Promise<void> {
    try {
      await this.configStore.activateSource(id);
      const source = (await this.configStore.listSources()).find((item) => item.id === id);
      await this.broadcastSources();
      await this.broadcastActiveConfig();
      const { config, apiKey } = await this.configStore.load();
      void this.refreshProviderModels(config.provider, config.baseUrl, apiKey);
      this.postConfigNotice("info", `已切换到来源：${source?.name ?? id}`);
    } catch (error) {
      this.reportConfigError("切换来源失败", error);
    }
  }

  private async duplicateSource(id: string): Promise<void> {
    try {
      const duplicated = await this.configStore.duplicateSource(id);
      this.output.appendLine(`[config] 已复制模型来源：${duplicated.name}`);
      await this.broadcastSources();
      this.postConfigNotice(
        "info",
        `已复制来源：${duplicated.name}，可编辑卡片修改模型，在对话框选择器中使用`,
      );
    } catch (error) {
      this.reportConfigError("复制来源失败", error);
    }
  }

  private async deleteSource(id: string): Promise<void> {
    try {
      await this.configStore.deleteSource(id);
      await this.broadcastSources();
      await this.broadcastActiveConfig();
      const loaded = await this.configStore.load();
      void this.refreshProviderModels(loaded.config.provider, loaded.config.baseUrl, loaded.apiKey);
      this.postConfigNotice("info", "已删除来源");
    } catch (error) {
      this.reportConfigError("删除来源失败", error);
    }
  }

  private async saveGlobalSettings(input: SaveGlobalSettingsInput): Promise<void> {
    try {
      await this.configStore.saveGlobalSettings(input);
      await this.broadcastActiveConfig();
      this.postConfigNotice("info", "搜索设置已保存");
    } catch (error) {
      this.reportConfigError("保存搜索设置失败", error);
    }
  }

  /** 向所有界面广播当前激活来源解析出的配置 */
  private async broadcastActiveConfig(): Promise<void> {
    const { config, apiKey, searchApiKey } = await this.configStore.load();
    const publicConfig = toPublicConfig(config, apiKey, searchApiKey);
    this.webviewViewHost.post("history", { type: "config_saved", config: publicConfig });
    for (const runtime of this.sessionManager.listRuntimes()) {
      this.webviewViewHost.postToRuntime(runtime, {
        type: "config_saved",
        config: publicConfig,
      });
    }
    if (config.provider === "openai-siwc" && this.siwcModels.length === 0) {
      void this.refreshSiwcModels();
    }
    // 来源切换或联网搜索开关变化会影响工具启用状态，同步刷新能力快照
    this.broadcastCapabilities();
  }

  /** 设置界面初始化时读取来源列表并异步刷新各来源剩余额度 */
  private async getSources(): Promise<ModelSourceInfo[]> {
    const sources = await this.configStore.listSources();
    void this.refreshSourceQuotas();
    return this.attachSourceQuotas(sources);
  }

  private attachSourceQuotas(sources: readonly ModelSourceInfo[]): ModelSourceInfo[] {
    return sources.map((source) => {
      const quota = this.sourceQuotas.get(source.id);
      return quota ? { ...source, quota } : { ...source };
    });
  }

  private async broadcastSources(): Promise<void> {
    const sources = await this.configStore.listSources();
    this.postSources(this.attachSourceQuotas(sources));
    void this.refreshSourceQuotas();
  }

  /** 来源列表是模型选择器的唯一事实来源：同时推送给设置界面与所有会话面板 */
  private postSources(sources: readonly ModelSourceInfo[]): void {
    this.webviewViewHost.post("history", { type: "sources_updated", sources });
    for (const runtime of this.sessionManager.listRuntimes()) {
      this.webviewViewHost.postToRuntime(runtime, { type: "sources_updated", sources });
    }
  }

  /** 查询各来源剩余额度/余额（有对应接口才查询），完成后推送更新后的来源列表 */
  private async refreshSourceQuotas(): Promise<void> {
    const seq = ++this.sourceQuotaSeq;
    try {
      const entries = await this.configStore.loadResolvedSources();
      const next = new Map<string, string>();
      await Promise.all(
        entries.map(async (entry) => {
          const preset = findProviderPreset(entry.provider);
          if (!preset || !entry.apiKey) {
            return;
          }
          try {
            if (preset.quota) {
              const snapshot = await fetchProviderQuota(
                { provider: preset.id, baseUrl: entry.baseUrl },
                entry.apiKey,
                this.modelFetch ? { fetchImpl: this.modelFetch } : undefined,
              );
              const text = formatQuotaSnapshot(snapshot);
              if (text) {
                next.set(entry.id, text);
              }
            } else if (preset.balance) {
              const balance = await fetchProviderBalance(
                { provider: preset.id, baseUrl: entry.baseUrl },
                entry.apiKey,
                this.modelFetch,
              );
              if (balance) {
                next.set(entry.id, formatSourceBalance(balance));
              }
            }
          } catch (error) {
            this.output.appendLine(
              `[quota] 查询 ${preset.label} 剩余额度失败：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }),
      );
      if (seq !== this.sourceQuotaSeq) {
        return;
      }
      this.sourceQuotas.clear();
      for (const [id, text] of next) {
        this.sourceQuotas.set(id, text);
      }
      const sources = await this.configStore.listSources();
      if (seq !== this.sourceQuotaSeq) {
        return;
      }
      this.postSources(this.attachSourceQuotas(sources));
    } catch (error) {
      this.output.appendLine(
        `[quota] 刷新来源剩余额度失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private postConfigNotice(level: "info" | "error", message: string): void {
    this.webviewViewHost.post("history", { type: "notice", level, message });
    for (const runtime of this.sessionManager.listRuntimes()) {
      this.webviewViewHost.postToRuntime(runtime, { type: "notice", level, message });
    }
  }

  private reportConfigError(prefix: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.output.appendLine(`[config] ${prefix}：${message}`);
    this.postConfigNotice("error", `${prefix}：${message}`);
  }
}
