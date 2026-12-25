import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildDefaultSystemPrompt,
  type AgentConfig,
  type Capability,
} from "@native-agent/agent-core";
import type { SiwcStatus } from "@native-agent/llm";
import type {
  ModelOptionInfo,
  ProviderBalance,
  SaveConfigInput,
  SiwcStatusInfo,
} from "@native-agent/protocol";
import { fetchProviderBalance } from "./balance";
import { BrowserBridge } from "./browser/bridge";
import { ConfigStore, toPublicConfig } from "./config-store";
import { HtmlExporter } from "./export-html";
import { describeRuntimeEnvironment } from "./host";
import { McpManager } from "./mcp/manager";
import { PromptRunner, SessionManager, SessionStore } from "./session";
import { SiwcAuthService } from "./siwc-auth-service";
import { SkillManager } from "./skills/manager";
import { assembleCapabilities } from "./tools/index";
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
  private siwcModels: ModelOptionInfo[] = [];
  private siwcModelsLoading?: Promise<void>;
  private readonly sessionStore: SessionStore;
  private readonly mcpManager: McpManager;
  private readonly skillManager: SkillManager;
  private readonly browserBridge: BrowserBridge;
  private readonly workspaceActions: WorkspaceActions;
  private readonly htmlExporter: HtmlExporter;
  readonly webviewViewHost: WebviewViewHost;
  private readonly sessionManager: SessionManager;
  private readonly promptRunner: PromptRunner;
  private balance: ProviderBalance | null = null;
  private balanceSeq = 0;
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
    this.configStore = new ConfigStore(context, log);
    this.siwcAuthService = new SiwcAuthService({
      dataDir: context.globalStorageUri.fsPath,
      log,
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
        saveConfig: (input) => this.saveConfig(input),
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
      getBalance: () => this.balance,
      refreshBalance: (config, apiKey) => this.refreshBalance(config, apiKey),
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
      refreshBalance: (config, apiKey) => this.refreshBalance(config, apiKey),
      siwcTokenProvider: () => this.siwcAuthService.getAccessToken(),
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

  /** 装配当前配置下启用的能力：按能力组顺序收集工具与提示词片段 */
  private buildCapabilities(
    config: AgentConfig,
    apiKey: string | undefined,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[] {
    return assembleCapabilities({
      config,
      apiKey,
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
    });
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
    const { config } = await this.configStore.load();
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
          config,
          browserEnabled,
          browserAvailable: browserRuntime.available,
          ...(browserRuntime.error ? { browserError: browserRuntime.error } : {}),
          mcpManager: this.mcpManager,
          skillManager: this.skillManager,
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

  private async refreshBalance(config: AgentConfig, apiKey: string | undefined): Promise<void> {
    const seq = ++this.balanceSeq;
    let balance: ProviderBalance | null = null;
    try {
      balance = await fetchProviderBalance(config, apiKey);
    } catch (error) {
      this.output.appendLine(
        `[balance] 查询余额失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (seq !== this.balanceSeq) {
      return;
    }
    this.balance = balance;
    for (const runtime of this.sessionManager.listRuntimes()) {
      this.webviewViewHost.postToRuntime(runtime, { type: "balance", balance });
    }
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
      ...(status.loggedIn && this.siwcModels.length > 0 ? { models: this.siwcModels } : {}),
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

  private async saveConfig(input: SaveConfigInput): Promise<void> {
    try {
      const { config, apiKey, searchApiKey } = await this.configStore.save(input);
      const publicConfig = toPublicConfig(config, apiKey, searchApiKey);
      this.webviewViewHost.post("history", { type: "config_saved", config: publicConfig });
      for (const runtime of this.sessionManager.listRuntimes()) {
        this.webviewViewHost.postToRuntime(runtime, {
          type: "config_saved",
          config: publicConfig,
        });
      }
      void this.refreshBalance(config, apiKey);
      if (config.provider === "openai-siwc" && this.siwcModels.length === 0) {
        void this.refreshSiwcModels();
      }
      // 联网搜索开关等配置变化会影响工具启用状态，同步刷新能力快照
      this.broadcastCapabilities();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[config] 保存设置失败：${message}`);
      this.webviewViewHost.post("history", {
        type: "notice",
        level: "error",
        message: `保存设置失败：${message}`,
      });
      for (const runtime of this.sessionManager.listRuntimes()) {
        this.webviewViewHost.postToRuntime(runtime, {
          type: "notice",
          level: "error",
          message: `保存设置失败：${message}`,
        });
      }
    }
  }
}
