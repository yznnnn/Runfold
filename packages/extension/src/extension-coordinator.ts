import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildDefaultSystemPrompt,
  normalizeContextItem,
  type AgentConfig,
  type Capability,
  type ChatContextItem,
  type ProviderBalance,
  type SaveConfigInput,
} from "@native-agent/agent-core";
import { fetchProviderBalance } from "./balance";
import { BrowserManager } from "./browser/manager";
import { BrowserPanelManager } from "./browser/panel";
import type { BrowserPanelCommand } from "./browser/protocol";
import { BrowserSettingsStore } from "./browser/settings";
import { ConfigStore, toPublicConfig } from "./config-store";
import { describeRuntimeEnvironment } from "./host";
import { McpManager } from "./mcp/manager";
import { PromptRunner } from "./prompt-runner";
import { SessionManager, type SessionRuntime } from "./session-manager";
import { SessionStore } from "./session-store";
import { SkillManager } from "./skills/manager";
import { assembleCapabilities } from "./tools/index";
import { WebviewViewHost } from "./webview-view-host";

const DISABLE_AI_FEATURES_SETTING = "chat.disableAIFeatures";

/** 导出 HTML 时使用的主题变量，补全 Webview 中由 VS Code 注入的 --vscode-* 变量 */
const EXPORT_THEME_CSS = `
:root {
  color-scheme: light dark;
  --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --vscode-font-size: 13px;
  --vscode-editor-font-family: Consolas, "Courier New", monospace;
  --vscode-foreground: #1f1f1f;
  --vscode-editor-background: #ffffff;
  --vscode-sideBar-background: #ffffff;
  --vscode-editorWidget-background: #f8f8f8;
  --vscode-input-background: rgba(128, 128, 128, 0.12);
  --vscode-input-foreground: #1f1f1f;
  --vscode-input-border: rgba(128, 128, 128, 0.35);
  --vscode-widget-border: rgba(128, 128, 128, 0.3);
  --vscode-textLink-foreground: #0066bf;
  --vscode-textCodeBlock-background: rgba(128, 128, 128, 0.12);
  --vscode-textBlockQuote-background: rgba(128, 128, 128, 0.1);
  --vscode-button-background: #0e639c;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #1177bb;
  --vscode-button-secondaryBackground: rgba(128, 128, 128, 0.25);
  --vscode-button-secondaryForeground: #1f1f1f;
  --vscode-button-secondaryHoverBackground: rgba(128, 128, 128, 0.35);
  --vscode-errorForeground: #c72e2e;
  --vscode-testing-iconPassed: #1f8a3b;
  --vscode-focusBorder: #007fd4;
  --vscode-inputValidation-errorBorder: rgba(199, 46, 46, 0.5);
  --vscode-inputValidation-errorBackground: rgba(199, 46, 46, 0.08);
  --vscode-inputValidation-warningBorder: #b89500;
  --vscode-inputValidation-warningBackground: rgba(204, 167, 0, 0.12);
  --vscode-toolbar-hoverBackground: rgba(128, 128, 128, 0.18);
  --vscode-scrollbarSlider-background: rgba(128, 128, 128, 0.35);
  --vscode-scrollbarSlider-hoverBackground: rgba(128, 128, 128, 0.55);
}
@media (prefers-color-scheme: dark) {
  :root {
    --vscode-foreground: #d4d4d4;
    --vscode-editor-background: #1e1e1e;
    --vscode-sideBar-background: #181818;
    --vscode-editorWidget-background: #252526;
    --vscode-input-background: rgba(128, 128, 128, 0.18);
    --vscode-input-foreground: #d4d4d4;
    --vscode-textLink-foreground: #3794ff;
    --vscode-textCodeBlock-background: rgba(128, 128, 128, 0.16);
    --vscode-textBlockQuote-background: rgba(128, 128, 128, 0.12);
    --vscode-button-secondaryForeground: #d4d4d4;
    --vscode-errorForeground: #f48771;
    --vscode-testing-iconPassed: #73c991;
    --vscode-inputValidation-errorBorder: rgba(244, 135, 113, 0.5);
    --vscode-inputValidation-errorBackground: rgba(244, 135, 113, 0.1);
    --vscode-inputValidation-warningBorder: #cca700;
    --vscode-inputValidation-warningBackground: rgba(204, 167, 0, 0.1);
  }
}
`;

/** 导出页面的布局覆盖样式：取消 Webview 的固定高度与内部滚动 */
const EXPORT_PAGE_CSS = `
html, body {
  height: auto;
  min-height: 100%;
  overflow: auto;
}
body {
  margin: 0;
  padding: 0;
  background: var(--vscode-editor-background);
  color: var(--vscode-foreground);
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
}
.export-page {
  max-width: 980px;
  margin: 0 auto;
  padding: 28px 20px 40px;
}
.export-page .messages {
  height: auto;
  min-height: 0;
  overflow: visible;
  padding: 0;
  gap: 12px;
}
.export-page .reasoning-content,
.export-page .fold-block pre,
.export-page .system-prompt-block pre {
  max-height: none;
  overflow: visible;
}
`;

/** 将 KaTeX CSS 中的 woff2 字体内联为 base64，保证导出文件可离线独立打开 */
async function inlineKatexFonts(css: string, fontsDir: string): Promise<string> {
  const cleaned = css.replace(
    /,url\(fonts\/[^)]+\.woff\) format\("woff"\),url\(fonts\/[^)]+\.ttf\) format\("truetype"\)/g,
    "",
  );
  const cache = new Map<string, string>();
  const pattern = /url\((fonts\/[^)]+\.woff2)\)/g;
  for (const match of cleaned.matchAll(pattern)) {
    const relative = match[1]!;
    if (cache.has(relative)) {
      continue;
    }
    try {
      const data = await fs.readFile(path.join(fontsDir, path.basename(relative)));
      cache.set(relative, `data:font/woff2;base64,${data.toString("base64")}`);
    } catch {
      // 字体缺失时保留原相对路径
    }
  }
  return cleaned.replace(pattern, (full, relative: string) => cache.get(relative) ?? full);
}

/** 地址栏输入规范化：没有协议时本地地址默认 http，其余默认 https */
function normalizeBrowserAddress(raw: string): string {
  const input = String(raw ?? "").trim();
  if (!input) {
    throw new Error("请输入网址");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) {
    return input;
  }
  const isLocal =
    /^(localhost(?::\d+)?(?:\/|$)|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(
      input,
    );
  return `${isLocal ? "http" : "https"}://${input}`;
}

/**
 * 扩展宿主侧组合根：装配存储、能力管理器与会话/运行/视图模块，
 * 负责浏览器桥接、编辑器动作、导出与配置保存等跨模块协调。
 */
export class ExtensionCoordinator {
  private readonly environmentText: string;
  private readonly configStore: ConfigStore;
  private readonly sessionStore: SessionStore;
  private readonly mcpManager: McpManager;
  private readonly skillManager: SkillManager;
  private readonly browserManager: BrowserManager;
  private readonly browserPanelManager: BrowserPanelManager;
  private readonly browserSettings: BrowserSettingsStore;
  readonly webviewViewHost: WebviewViewHost;
  private readonly sessionManager: SessionManager;
  private readonly promptRunner: PromptRunner;
  private browserEnabled = false;
  private balance: ProviderBalance | null = null;
  private balanceSeq = 0;
  private initPromise?: Promise<void>;

  constructor(
    private readonly context: vscode.ExtensionContext,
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
    this.browserSettings = new BrowserSettingsStore(context.globalStorageUri.fsPath, log);
    this.browserPanelManager = new BrowserPanelManager({
      extensionUri: context.extensionUri,
      log,
      onUserClose: (sessionId) => {
        void this.handleBrowserPanelClosedByUser(sessionId);
      },
      onVisibilityChange: (sessionId, visible) => {
        this.browserManager.setStreamingActive(sessionId, visible);
      },
      onResize: (sessionId, width, height) => {
        this.browserManager.setViewport(sessionId, width, height);
      },
      onCommand: (sessionId, command) => {
        void this.handleBrowserPanelCommand(sessionId, command);
      },
    });
    this.browserManager = new BrowserManager({
      log,
      onEvent: (sessionId, event) => {
        this.browserPanelManager.handleEvent(sessionId, event);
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
        setBrowserEnabled: (enabled) => this.setBrowserEnabled(enabled),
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
      openContext: (runtime, contextItem) => this.openContext(runtime, contextItem),
      openUrl: (runtime, url) => this.openUrlInSimpleBrowser(runtime, url),
      exportHtml: (runtime, bodyHtml) => this.exportHtml(runtime, bodyHtml),
      closeBrowserSession: (sessionId) => this.closeBrowserSession(sessionId),
      getBalance: () => this.balance,
      refreshBalance: (config, apiKey) => this.refreshBalance(config, apiKey),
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
      browserEnabled: this.browserEnabled,
      browserManager: this.browserManager,
      ensureBrowserPanel: (id) => this.ensureBrowserPanel(id),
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
    const browserRuntime = this.browserManager.describe();
    this.webviewViewHost.post("capabilities", {
      type: "capabilities_snapshot",
      snapshot: {
        mcpServers: this.mcpManager.getSnapshot(),
        mcpConfigJson: this.mcpManager.getCustomConfigJson(),
        skills: this.skillManager.getSnapshot(),
        skillDirs: this.skillManager.getDirectories(),
        browser: {
          enabled: this.browserEnabled,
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
    this.browserPanelManager.dispose();
    void this.browserManager.dispose();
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
    this.browserEnabled = await this.browserSettings.loadEnabled();
    this.sessionManager.broadcastSessionList();
    this.broadcastCapabilities();
  }

  async createNewSession(): Promise<void> {
    await this.sessionManager.createNewSession();
  }

  async reviveSessionPanel(panel: vscode.WebviewPanel, sessionId: string): Promise<void> {
    await this.sessionManager.reviveSessionPanel(panel, sessionId);
  }

  /** 选择与会话面板不同的编辑器分组，已有其他分组则复用，否则分屏打开 */
  private resolveBesideColumn(sessionColumn?: vscode.ViewColumn): vscode.ViewColumn {
    if (sessionColumn === undefined) {
      return vscode.ViewColumn.Beside;
    }
    const others = vscode.window.tabGroups.all.filter(
      (group) => group.viewColumn !== sessionColumn,
    );
    if (others.length === 0) {
      return vscode.ViewColumn.Beside;
    }
    others.sort(
      (a, b) => Math.abs(a.viewColumn - sessionColumn) - Math.abs(b.viewColumn - sessionColumn),
    );
    return others[0]!.viewColumn;
  }

  private resolveContextTargetColumn(runtime: SessionRuntime): vscode.ViewColumn {
    return this.resolveBesideColumn(runtime.panel?.viewColumn);
  }

  private async ensureBrowserPanel(sessionId: string): Promise<void> {
    const runtime = this.sessionManager
      .listRuntimes()
      .find((item) => item.sessionId === sessionId);
    this.browserPanelManager.show(
      sessionId,
      this.resolveBesideColumn(runtime?.panel?.viewColumn),
    );
  }

  private async closeBrowserSession(sessionId: string): Promise<void> {
    await this.browserManager.closeSession(sessionId, "closed");
    this.browserPanelManager.closePanel(sessionId);
  }

  private async handleBrowserPanelClosedByUser(sessionId: string): Promise<void> {
    await this.browserManager.closeSession(sessionId, "closed");
  }

  reviveBrowserPanel(panel: vscode.WebviewPanel, sessionId: string): void {
    this.browserPanelManager.revive(panel, sessionId);
  }

  /** 打开一个不依赖 Agent 会话的独立手动浏览器标签页 */
  async openManualBrowser(): Promise<void> {
    await this.ensureInitialized();
    if (!this.browserEnabled) {
      void vscode.window.showWarningMessage("请先在“能力管理”中启用浏览器控制，再打开浏览器。");
      return;
    }
    const sessionId = `manual-${crypto.randomBytes(6).toString("hex")}`;
    this.output.appendLine(`[browser] 打开手动浏览器 ${sessionId}`);
    this.browserPanelManager.show(sessionId, vscode.ViewColumn.Active);
  }

  private async handleBrowserPanelCommand(
    sessionId: string,
    command: BrowserPanelCommand,
  ): Promise<void> {
    switch (command.type) {
      case "navigate": {
        try {
          const target = normalizeBrowserAddress(command.url);
          const session = await this.browserManager.getOrCreateSession(sessionId);
          await session.navigate(target);
        } catch (error) {
          await this.reportBrowserPanelError(sessionId, error);
        }
        break;
      }
      case "back":
      case "forward":
      case "reload": {
        const session = this.browserManager.getExistingSession(sessionId);
        if (!session) {
          return;
        }
        try {
          if (command.type === "back") {
            await session.back();
          } else if (command.type === "forward") {
            await session.goForward();
          } else {
            await session.reload();
          }
        } catch (error) {
          await this.reportBrowserPanelError(sessionId, error);
        }
        break;
      }
      case "mouse": {
        const session = this.browserManager.getExistingSession(sessionId);
        session?.inputMouse(command.action, command.x, command.y, command.button, command.clickCount);
        break;
      }
      case "wheel": {
        const session = this.browserManager.getExistingSession(sessionId);
        session?.inputWheel(command.deltaX, command.deltaY, command.x, command.y);
        break;
      }
      case "key": {
        const session = this.browserManager.getExistingSession(sessionId);
        session?.inputKey(command.key, command.modifiers ?? []);
        break;
      }
      case "text": {
        const session = this.browserManager.getExistingSession(sessionId);
        session?.inputText(command.text);
        break;
      }
      default:
        break;
    }
  }

  private async reportBrowserPanelError(sessionId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.output.appendLine(`[browser] 手动浏览操作失败 session=${sessionId}：${message}`);
    const session = this.browserManager.getExistingSession(sessionId);
    const info = session
      ? await session.getInfo().catch(() => ({ url: "", title: "" }))
      : { url: "", title: "" };
    this.browserPanelManager.handleEvent(sessionId, {
      type: "state",
      url: info.url,
      title: info.title,
      status: "error",
      error: message,
    });
  }

  private async setBrowserEnabled(enabled: boolean): Promise<void> {
    if (this.browserEnabled === enabled) {
      return;
    }
    this.browserEnabled = enabled;
    await this.browserSettings.saveEnabled(enabled);
    this.output.appendLine(`[browser] 浏览器控制已${enabled ? "启用" : "关闭"}`);
    if (!enabled) {
      await this.browserManager.closeAll("closed");
      this.browserPanelManager.closeAllPanels();
    }
    await this.refreshRuntimesAfterCapabilitiesChange();
    this.broadcastCapabilities();
  }

  /** 在内置 Simple Browser 标签页中打开外链，优先使用会话之外的编辑器分组 */
  private async openUrlInSimpleBrowser(runtime: SessionRuntime, url: string): Promise<void> {
    const uri = vscode.Uri.parse(url);
    try {
      await vscode.commands.executeCommand("simpleBrowser.api.open", uri, {
        viewColumn: this.resolveContextTargetColumn(runtime),
        preserveFocus: false,
      });
      return;
    } catch (error) {
      this.output.appendLine(
        `[browser] simpleBrowser.api.open 失败，尝试 simpleBrowser.show：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await vscode.commands.executeCommand("simpleBrowser.show", url);
      return;
    } catch (error) {
      this.output.appendLine(
        `[browser] simpleBrowser.show 失败，回退到外部浏览器：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await vscode.env.openExternal(uri);
  }

  /** 打开上下文引用的文件；选区上下文会同时选中对应行范围 */
  async openContext(runtime: SessionRuntime, raw: ChatContextItem): Promise<void> {
    try {
      const context = normalizeContextItem(raw);
      if (!context) {
        return;
      }
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder) {
        vscode.window.showWarningMessage("请先打开工作区文件夹");
        return;
      }
      const uri = vscode.Uri.joinPath(workspaceFolder.uri, ...context.path.split("/"));
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, {
        viewColumn: this.resolveContextTargetColumn(runtime),
        preview: false,
        preserveFocus: false,
      });
      if (context.kind !== "selection" || document.lineCount === 0) {
        return;
      }
      const startLine = Math.min(Math.max(1, context.startLine), document.lineCount);
      const endLine = Math.min(Math.max(startLine, context.endLine), document.lineCount);
      const range = new vscode.Range(
        new vscode.Position(startLine - 1, 0),
        new vscode.Position(endLine - 1, document.lineAt(endLine - 1).text.length),
      );
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[context] 打开上下文文件失败：${message}`);
      vscode.window.showErrorMessage(`打开文件失败：${message}`);
    }
  }

  async addFileContext(uri?: vscode.Uri): Promise<void> {
    try {
      const providedUri =
        uri && typeof uri.scheme === "string" && typeof uri.fsPath === "string" ? uri : undefined;
      const target = providedUri ?? vscode.window.activeTextEditor?.document.uri;
      if (!target) {
        vscode.window.showInformationMessage("没有可添加到对话的文件");
        return;
      }
      const resolved = await this.resolveWorkspaceFileContext(target);
      if ("error" in resolved) {
        vscode.window.showWarningMessage(resolved.error);
        return;
      }
      const runtime = await this.sessionManager.ensureContextRuntime();
      if (!runtime) {
        return;
      }
      this.sessionManager.postContext(runtime, { kind: "file", path: resolved.path });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[context] 添加文件上下文失败：${message}`);
      vscode.window.showErrorMessage(`添加到对话失败：${message}`);
    }
  }

  async addSelectionContext(): Promise<void> {
    try {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("请先在编辑器中选中要添加的行");
        return;
      }
      if (editor.selection.isEmpty) {
        vscode.window.showInformationMessage("请先选中要添加到对话的行");
        return;
      }
      const resolved = await this.resolveWorkspaceFileContext(editor.document.uri);
      if ("error" in resolved) {
        vscode.window.showWarningMessage(resolved.error);
        return;
      }
      const { start, end } = editor.selection;
      const startLine = start.line + 1;
      const endLine = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
      const runtime = await this.sessionManager.ensureContextRuntime();
      if (!runtime) {
        return;
      }
      this.sessionManager.postContext(runtime, {
        kind: "selection",
        path: resolved.path,
        startLine,
        endLine: Math.max(startLine, endLine),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[context] 添加选区上下文失败：${message}`);
      vscode.window.showErrorMessage(`添加到对话失败：${message}`);
    }
  }

  /** 把 URI 解析为工作区相对路径（/ 分隔）；不在工作区或不是文件时返回错误说明 */
  private async resolveWorkspaceFileContext(
    uri: vscode.Uri,
  ): Promise<{ path: string } | { error: string }> {
    if (uri.scheme !== "file" && uri.scheme !== "vscode-remote") {
      return { error: "只能添加工作区内的文件" };
    }
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      return { error: "请先打开工作区文件夹" };
    }
    const sanitize = (value: string): string => {
      const trimmed = value.trim();
      if (process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(trimmed)) {
        return trimmed.slice(1).replace(/\//g, "\\");
      }
      return trimmed;
    };
    const candidates = new Set<string>();
    if (uri.fsPath) {
      candidates.add(sanitize(uri.fsPath));
    }
    try {
      const decoded = decodeURIComponent(uri.path);
      if (decoded) {
        candidates.add(sanitize(decoded));
      }
    } catch {
      // 无法解码时忽略该候选路径
    }
    const root = path.resolve(workspaceRoot);
    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }
      const absolute = path.resolve(candidate);
      const relative = path.relative(root, absolute);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        continue;
      }
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(absolute);
      } catch {
        return { error: "文件不存在或无法访问" };
      }
      if (!stat.isFile()) {
        return { error: "暂不支持添加文件夹，请选择文件" };
      }
      return { path: relative.split(path.sep).join("/") };
    }
    return { error: "只能添加当前工作区内的文件" };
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

  private async exportHtml(runtime: SessionRuntime, bodyHtml: string): Promise<void> {
    if (!bodyHtml.trim()) {
      this.webviewViewHost.postToRuntime(runtime, {
        type: "notice",
        level: "error",
        message: "当前没有可导出的对话内容",
      });
      return;
    }
    try {
      const now = new Date();
      const pad = (value: number, length = 2): string => String(value).padStart(length, "0");
      const stamp =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const fileName = `native-agent-chat-${stamp}.html`;
      const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
      const defaultUri = workspaceUri
        ? vscode.Uri.joinPath(workspaceUri, fileName)
        : vscode.Uri.file(path.join(os.homedir(), fileName));
      const target = await vscode.window.showSaveDialog({
        title: "导出对话为 HTML",
        saveLabel: "导出",
        filters: { "HTML 文件": ["html"] },
        defaultUri,
      });
      if (!target) {
        return;
      }

      const distDir = path.join(this.context.extensionUri.fsPath, "dist");
      const [webviewCss, katexCssRaw] = await Promise.all([
        fs.readFile(path.join(distDir, "webview.css"), "utf8"),
        fs.readFile(path.join(distDir, "katex.min.css"), "utf8"),
      ]);
      const katexCss = await inlineKatexFonts(katexCssRaw, path.join(distDir, "fonts"));
      const titleTimestamp =
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Native Agent 对话记录 · ${titleTimestamp}</title>
  <style>${EXPORT_THEME_CSS}</style>
  <style>${katexCss}</style>
  <style>${webviewCss}</style>
  <style>${EXPORT_PAGE_CSS}</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
      await vscode.workspace.fs.writeFile(target, Buffer.from(html, "utf8"));
      this.webviewViewHost.postToRuntime(runtime, {
        type: "notice",
        level: "info",
        message: `对话已导出：${target.fsPath}`,
      });
    } catch (error) {
      this.webviewViewHost.postToRuntime(runtime, {
        type: "notice",
        level: "error",
        message: `导出失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}
