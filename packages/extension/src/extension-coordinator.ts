import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildDefaultSystemPrompt,
  type AgentConfig,
  type Capability,
  type ProviderBalance,
  type SaveConfigInput,
} from "@native-agent/agent-core";
import { fetchProviderBalance } from "./balance";
import { BrowserBridge } from "./browser/bridge";
import { ConfigStore, toPublicConfig } from "./config-store";
import { HtmlExporter } from "./export-html";
import { describeRuntimeEnvironment } from "./host";
import { McpManager } from "./mcp/manager";
import { PromptRunner } from "./prompt-runner";
import { SessionManager } from "./session-manager";
import { SessionStore } from "./session-store";
import { SkillManager } from "./skills/manager";
import { assembleCapabilities } from "./tools/index";
import { WebviewViewHost } from "./webview-view-host";
import { WorkspaceActions } from "./workspace-actions";

const DISABLE_AI_FEATURES_SETTING = "chat.disableAIFeatures";

/**
 * 扩展宿主侧组合根：装配存储、能力管理器与会话/运行/视图模块，
 * 负责初始化流程、能力广播、配置保存与余额刷新等跨模块协调。
 */
export class ExtensionCoordinator {
  private readonly environmentText: string;
  private readonly configStore: ConfigStore;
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
    if (!this.webviewViewHost.hasView("capabilities")) {
      return;
    }
    const browserRuntime = this.browserBridge.browserManager.describe();
    this.webviewViewHost.post("capabilities", {
      type: "capabilities_snapshot",
      snapshot: {
        mcpServers: this.mcpManager.getSnapshot(),
        mcpConfigJson: this.mcpManager.getCustomConfigJson(),
        skills: this.skillManager.getSnapshot(),
        skillDirs: this.skillManager.getDirectories(),
        browser: {
          enabled: this.browserBridge.isEnabled(),
          available: browserRuntime.available,
          ...(browserRuntime.browserName ? { browserName: browserRuntime.browserName } : {}),
          ...(browserRuntime.executablePath
            ? { executablePath: browserRuntime.executablePath }
            : {}),
          activeSessions: browserRuntime.activeSessions,
          ...(browserRuntime.error ? { error: browserRuntime.error } : {}),
        },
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

  private async saveConfig(input: SaveConfigInput): Promise<void> {
    try {
      const { config, apiKey, searchApiKey } = await this.configStore.save(input);
      const publicConfig = toPublicConfig(config, apiKey, searchApiKey);
      this.webviewViewHost.post("settings", { type: "config_saved", config: publicConfig });
      for (const runtime of this.sessionManager.listRuntimes()) {
        this.webviewViewHost.postToRuntime(runtime, {
          type: "config_saved",
          config: publicConfig,
        });
      }
      void this.refreshBalance(config, apiKey);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[config] 保存设置失败：${message}`);
      this.webviewViewHost.post("settings", {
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
