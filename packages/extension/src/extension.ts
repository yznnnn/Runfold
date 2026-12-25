import * as vscode from "vscode";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  AgentSession,
  MAX_IMAGE_DIMENSION,
  buildDefaultSystemPrompt,
  buildUserPromptWithContext,
  createModelClient,
  normalizeContextItem,
  normalizeContexts,
  parseImageDataUrl,
  readImageDimensions,
  sniffImageMime,
  type AgentConfig,
  type AgentEvent,
  type ApprovalRequest,
  type Capability,
  type ChatContextItem,
  type ExtensionToWebviewMessage,
  type ImageAttachment,
  type ProviderBalance,
  type PublicConfig,
  type SaveConfigInput,
  type SessionStepRecord,
  type SessionToolCallRecord,
  type SessionTurnEndRecord,
  type TokenUsage,
  type TurnMeta,
  type UserQuestionAnswer,
  type UserQuestionRequest,
  type UserQuestionResponse,
  type WebviewToExtensionMessage,
} from "@native-agent/agent-core";
import { describeRuntimeEnvironment, VsCodeAgentHost } from "./host";
import { fetchProviderBalance } from "./balance";
import { ConfigStore } from "./config-store";
import { McpManager } from "./mcp/manager";
import { SessionStore, type LoadedSession } from "./session-store";
import { SkillManager } from "./skills/manager";
import { isSafeFileId } from "./storage";
import { BrowserManager } from "./browser/manager";
import { BROWSER_VIEW_TYPE, BrowserPanelManager } from "./browser/panel";
import { BrowserSettingsStore } from "./browser/settings";
import type { BrowserPanelCommand } from "./browser/protocol";
import { assembleCapabilities, CapabilityToolkit } from "./tools/index";

const MAX_UI_TOOL_RESULT = 12000;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_DATA_URL_LENGTH = 8 * 1024 * 1024;
const IMAGE_NORMALIZATION_TIMEOUT_MS = 20000;
const IMAGE_NORMALIZATION_CACHE_LIMIT = 32;
const HISTORY_VIEW_TYPE = "nativeAgent.history";
const SETTINGS_VIEW_TYPE = "nativeAgent.settings";
const CAPABILITIES_VIEW_TYPE = "nativeAgent.capabilities";
const SESSION_VIEW_TYPE = "nativeAgent.session";
const DISABLE_AI_FEATURES_SETTING = "chat.disableAIFeatures";
const TITLE_TIMEOUT_MS = 15000;
const TITLE_SYSTEM_PROMPT =
  "你是会话标题生成器。请根据用户的第一条消息生成一个简洁的会话标题，只输出标题本身，不要引号、句号或解释，不超过 20 个汉字或 10 个英文单词，使用与用户消息相同的语言。";
type ViewKind = "history" | "settings" | "capabilities";
type WebviewKind = "session" | ViewKind;

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

/**
 * 校验单张图片附件：按文件头字节识别真实格式（不信任声明的 MIME），
 * 重写规范 data URL，并补齐归一化后的尺寸信息。
 */
function normalizeImageAttachment(raw: unknown, fallbackName?: string): ImageAttachment | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const dataUrl = record.dataUrl;
  if (typeof dataUrl !== "string" || dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
    return null;
  }
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed) {
    return null;
  }
  const bytes = Buffer.from(parsed.base64, "base64");
  if (bytes.length === 0) {
    return null;
  }
  const mime = sniffImageMime(bytes);
  if (!mime) {
    return null;
  }
  const dims = readImageDimensions(bytes);
  if (dims && (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION)) {
    return null;
  }
  const width = positiveInt(record.width) ?? dims?.width;
  const height = positiveInt(record.height) ?? dims?.height;
  const rawName = typeof record.name === "string" && record.name ? record.name : fallbackName;
  return {
    dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
    ...(rawName ? { name: rawName.slice(0, 120) } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

function normalizeImages(raw: unknown): ImageAttachment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const images: ImageAttachment[] = [];
  for (const item of raw) {
    const image = normalizeImageAttachment(item);
    if (!image) {
      continue;
    }
    images.push(image);
    if (images.length >= MAX_IMAGES_PER_MESSAGE) {
      break;
    }
  }
  return images;
}

function normalizeQuestionResponse(raw: unknown): UserQuestionResponse {
  if (!raw || typeof raw !== "object") {
    return { status: "declined" };
  }
  const record = raw as Record<string, unknown>;
  const status =
    record.status === "answered" || record.status === "cancelled" || record.status === "declined"
      ? record.status
      : "declined";
  if (status !== "answered") {
    return { status };
  }
  const answers: UserQuestionAnswer[] = [];
  if (Array.isArray(record.answers)) {
    for (const item of record.answers) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id) {
        continue;
      }
      const selected = Array.isArray(entry.selected)
        ? entry.selected.filter(
            (value): value is string => typeof value === "string" && value.length > 0,
          )
        : [];
      const custom =
        typeof entry.custom === "string" && entry.custom.trim()
          ? entry.custom.trim().slice(0, 2000)
          : undefined;
      answers.push({ id, selected, ...(custom ? { custom } : {}) });
    }
  }
  return { status: "answered", answers };
}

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

function toPublicConfig(
  config: AgentConfig,
  apiKey: string | undefined,
  searchApiKey: string | undefined,
): PublicConfig {
  return { ...config, hasApiKey: Boolean(apiKey), hasSearchApiKey: Boolean(searchApiKey) };
}

function modelDisplayName(config: AgentConfig): string {
  return config.provider === "mock" ? "Mock 模型" : config.model || "(未设置模型)";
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

interface BuildingToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status?: "done" | "error";
  result?: string;
  images?: ImageAttachment[];
  startedAt?: number;
  endedAt?: number;
}

interface BuildingStep {
  index: number;
  startedAt: number;
  reasoning: string;
  content: string;
  toolCalls: BuildingToolCall[];
  usage?: TokenUsage;
  generationMs?: number;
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

interface SessionRuntime {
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

class NativeAgentController {
  private readonly views = new Map<ViewKind, vscode.WebviewView>();
  private readonly environmentText: string;
  private readonly configStore: ConfigStore;
  private readonly sessionStore: SessionStore;
  private readonly mcpManager: McpManager;
  private readonly skillManager: SkillManager;
  private readonly browserManager: BrowserManager;
  private readonly browserPanelManager: BrowserPanelManager;
  private readonly browserSettings: BrowserSettingsStore;
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly openingSessions = new Set<string>();
  /** 工具读取图片的归一化结果缓存（按原始 data URL 哈希，LRU 淘汰） */
  private readonly imageNormalizationCache = new Map<string, ImageAttachment>();
  private browserEnabled = false;
  private activeSessionId: string | null = null;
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
    try {
      const { config, apiKey, searchApiKey } = await this.configStore.load();
      for (const runtime of this.runtimes.values()) {
        if (runtime.busy) {
          continue;
        }
        const capabilities = this.buildCapabilities(
          config,
          apiKey,
          searchApiKey,
          runtime.sessionId,
        );
        runtime.toolkit.setCapabilities(capabilities);
        runtime.session.setSystemPrompt(this.buildSystemPromptFromCapabilities(capabilities));
      }
    } catch (error) {
      this.output.appendLine(
        `[capabilities] 刷新会话工具失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private broadcastCapabilities(): void {
    if (!this.views.has("capabilities")) {
      return;
    }
    const browserRuntime = this.browserManager.describe();
    this.post("capabilities", {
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
    for (const runtime of this.runtimes.values()) {
      this.postToRuntime(runtime, { type: "available_skills", skills });
    }
  }

  /** 解析输入框开头的 /技能名，手动加载技能并拼接进模型请求 */
  private async expandSkillCommand(rawInput: string): Promise<string> {
    const match = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(rawInput.trim());
    if (!match) {
      return rawInput;
    }
    const name = match[1]!;
    const rest = (match[2] ?? "").trim();
    if (!this.skillManager.getPromptSkills().some((skill) => skill.name === name)) {
      return rawInput;
    }
    try {
      const content = await this.skillManager.loadForAgent(name);
      this.output.appendLine(`[skill] 手动加载 ${name}${rest ? "（附带请求）" : ""}`);
      if (rest) {
        return `用户通过 /${name} 手动加载了技能，请严格按下面的技能说明完成任务。\n\n<skill name="${name}">\n${content}\n</skill>\n\n用户请求：\n${rest}`;
      }
      return `用户通过 /${name} 手动加载了技能。请确认已加载该技能并简短说明已准备就绪，等待用户后续指令，不要调用工具。\n\n<skill name="${name}">\n${content}\n</skill>`;
    } catch (error) {
      this.output.appendLine(
        `[skill] 手动加载 ${name} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return rawInput;
    }
  }

  dispose(): void {
    void this.mcpManager.dispose();
    this.browserPanelManager.dispose();
    void this.browserManager.dispose();
  }

  resolveView(kind: ViewKind, webviewView: vscode.WebviewView): void {
    this.views.set(kind, webviewView);
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview, kind);
    webviewView.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
      void this.onViewMessage(kind, message).catch((error) => {
        this.output.appendLine(
          `[view:${kind}] 处理消息失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });
    webviewView.onDidDispose(() => {
      if (this.views.get(kind) === webviewView) {
        this.views.delete(kind);
      }
    });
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

  private post(kind: ViewKind, message: ExtensionToWebviewMessage): void {
    this.views.get(kind)?.webview.postMessage(message);
  }

  private postToHistory(message: ExtensionToWebviewMessage): void {
    this.post("history", message);
  }

  private postToRuntime(runtime: SessionRuntime, message: ExtensionToWebviewMessage): void {
    runtime.panel?.webview.postMessage(message);
  }

  private notifyHistory(level: "info" | "error", message: string): void {
    this.postToHistory({ type: "notice", level, message });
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
    this.broadcastSessionList();
    this.broadcastCapabilities();
  }

  private syncPanelTitles(): void {
    const summaries = new Map(this.sessionStore.listSessions().map((session) => [session.id, session]));
    for (const runtime of this.runtimes.values()) {
      if (!runtime.panel) {
        continue;
      }
      runtime.panel.title = summaries.get(runtime.sessionId)?.title ?? "新会话";
    }
  }

  private broadcastSessionList(): void {
    this.syncPanelTitles();
    const open = [...this.runtimes.values()].filter((runtime) => runtime.panel);
    const active = open.find((runtime) => runtime.panel?.active);
    this.activeSessionId = active?.sessionId ?? open[0]?.sessionId ?? null;
    this.postToHistory({
      type: "session_list",
      activeId: this.activeSessionId,
      openIds: open.map((runtime) => runtime.sessionId),
      sessions: this.sessionStore.listSessions(),
    });
  }

  private async onViewMessage(
    kind: ViewKind,
    message: WebviewToExtensionMessage,
  ): Promise<void> {
    if (message.type === "init") {
      await this.ensureInitialized();
      const { config, apiKey, searchApiKey } = await this.configStore.load();
      this.post(kind, {
        type: "init",
        config: toPublicConfig(config, apiKey, searchApiKey),
        busy: false,
        systemPrompt: this.buildSystemPrompt(config, apiKey, searchApiKey),
        skills: this.skillManager.getPromptSkills(),
      });
      if (kind === "history") {
        this.broadcastSessionList();
      }
      if (kind === "capabilities") {
        this.broadcastCapabilities();
      }
      return;
    }
    if (kind === "history") {
      switch (message.type) {
        case "open_session": {
          await this.openSession(message.id);
          break;
        }
        case "new_session": {
          await this.createNewSession();
          break;
        }
        case "delete_session": {
          await this.deleteSession(message.id);
          break;
        }
        case "rename_session": {
          await this.renameSession(message.id, message.title);
          break;
        }
        default:
          break;
      }
      return;
    }
    if (kind === "settings" && message.type === "save_config") {
      await this.saveConfig(message.config);
      return;
    }
    if (kind === "capabilities") {
      await this.ensureInitialized();
      try {
        switch (message.type) {
          case "save_mcp_config": {
            await this.mcpManager.saveCustomConfig(message.configJson);
            this.post("capabilities", {
              type: "notice",
              level: "info",
              message: "MCP 配置已保存并重新连接",
            });
            break;
          }
          case "set_mcp_enabled": {
            await this.mcpManager.setEnabled(message.name, message.enabled);
            break;
          }
          case "refresh_mcp": {
            await this.mcpManager.refresh();
            this.post("capabilities", {
              type: "notice",
              level: "info",
              message: "MCP 连接已刷新",
            });
            break;
          }
          case "set_browser_enabled": {
            await this.setBrowserEnabled(message.enabled);
            this.post("capabilities", {
              type: "notice",
              level: "info",
              message: message.enabled
                ? "浏览器控制已启用，下次对话将提供 browser_* 工具"
                : "浏览器控制已关闭",
            });
            break;
          }
          case "set_skill_enabled": {
            await this.skillManager.setEnabled(message.name, message.enabled);
            break;
          }
          case "refresh_skills": {
            await this.skillManager.refresh();
            this.post("capabilities", {
              type: "notice",
              level: "info",
              message: "技能列表已刷新",
            });
            break;
          }
          case "read_skill": {
            const result = await this.skillManager.getContent(message.name);
            this.post("capabilities", { type: "skill_content", result });
            break;
          }
          default:
            break;
        }
      } catch (error) {
        this.post("capabilities", {
          type: "notice",
          level: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      this.broadcastCapabilities();
    }
  }

  async createNewSession(): Promise<void> {
    try {
      await this.ensureInitialized();
      const sessionId = this.sessionStore.createSessionId();
      await this.openSession(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[sessions] 新建会话失败：${message}`);
      this.notifyHistory("error", `新建会话失败：${message}`);
    }
  }

  /** 查找可接收上下文的会话运行时；没有打开的会话时自动新建一个 */
  private async ensureContextRuntime(): Promise<SessionRuntime | null> {
    await this.ensureInitialized();
    let runtime = this.activeSessionId ? this.runtimes.get(this.activeSessionId) : undefined;
    if (!runtime?.panel) {
      runtime = [...this.runtimes.values()].find((item) => item.panel);
    }
    if (!runtime) {
      await this.createNewSession();
      runtime = this.activeSessionId ? this.runtimes.get(this.activeSessionId) : undefined;
      if (!runtime?.panel) {
        runtime = [...this.runtimes.values()].find((item) => item.panel);
      }
    }
    return runtime ?? null;
  }

  private postContext(runtime: SessionRuntime, context: ChatContextItem): void {
    if (runtime.webviewReady) {
      this.postToRuntime(runtime, { type: "context_added", context });
      return;
    }
    runtime.pendingContexts.push(context);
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
    const runtime = this.runtimes.get(sessionId);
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
    const info = session ? await session.getInfo().catch(() => ({ url: "", title: "" })) : { url: "", title: "" };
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
      const runtime = await this.ensureContextRuntime();
      if (!runtime) {
        return;
      }
      this.postContext(runtime, { kind: "file", path: resolved.path });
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
      const runtime = await this.ensureContextRuntime();
      if (!runtime) {
        return;
      }
      this.postContext(runtime, {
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

  private buildRuntime(
    sessionId: string,
    loaded: LoadedSession | null,
    config: AgentConfig,
    apiKey: string | undefined,
    searchApiKey: string | undefined,
  ): SessionRuntime {
    const capabilities = this.buildCapabilities(config, apiKey, searchApiKey, sessionId);
    const toolkit = new CapabilityToolkit(capabilities);
    const session = new AgentSession({
      toolRegistry: toolkit,
      systemPrompt: this.buildSystemPromptFromCapabilities(capabilities),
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

  private async openSession(sessionId: string): Promise<void> {
    await this.ensureInitialized();
    if (!isSafeFileId(sessionId)) {
      this.notifyHistory("error", "非法的会话标识");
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
      const loaded = await this.sessionStore.loadSession(sessionId);
      const { config, apiKey, searchApiKey } = await this.configStore.load();
      const created = this.buildRuntime(sessionId, loaded, config, apiKey, searchApiKey);
      this.runtimes.set(sessionId, created);
      const panel = vscode.window.createWebviewPanel(
        SESSION_VIEW_TYPE,
        "新会话",
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
        {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
          retainContextWhenHidden: true,
        },
      );
      this.attachPanel(created, panel);
      this.activeSessionId = sessionId;
      this.broadcastSessionList();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[sessions] 打开会话失败：${message}`);
      this.notifyHistory("error", `打开会话失败：${message}`);
    } finally {
      this.openingSessions.delete(sessionId);
    }
  }

  async reviveSessionPanel(panel: vscode.WebviewPanel, sessionId: string): Promise<void> {
    try {
      await this.ensureInitialized();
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
        const loaded = await this.sessionStore.loadSession(sessionId);
        const { config, apiKey, searchApiKey } = await this.configStore.load();
        const runtime = this.buildRuntime(sessionId, loaded, config, apiKey, searchApiKey);
        this.runtimes.set(sessionId, runtime);
        this.attachPanel(runtime, panel);
      }
      this.broadcastSessionList();
    } catch (error) {
      this.output.appendLine(
        `[sessions] 恢复会话标签失败：${error instanceof Error ? error.message : String(error)}`,
      );
      panel.dispose();
    }
  }

  private attachPanel(runtime: SessionRuntime, panel: vscode.WebviewPanel): void {
    runtime.panel = panel;
    runtime.webviewReady = false;
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
    };
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "assets", "agent.svg");
    panel.webview.html = this.getHtml(panel.webview, "session", runtime.sessionId);
    runtime.panelDisposables = [
      panel.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
        void this.onSessionMessage(runtime, message).catch((error) => {
          this.output.appendLine(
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
      void this.closeBrowserSession(runtime.sessionId);
    }
    this.broadcastSessionList();
  }

  private async onSessionMessage(
    runtime: SessionRuntime,
    message: WebviewToExtensionMessage,
  ): Promise<void> {
    switch (message.type) {
      case "init": {
        await this.ensureInitialized();
        const { config, apiKey, searchApiKey } = await this.configStore.load();
        this.postToRuntime(runtime, {
          type: "init",
          config: toPublicConfig(config, apiKey, searchApiKey),
          busy: runtime.busy,
          systemPrompt: this.buildSystemPrompt(config, apiKey, searchApiKey),
          skills: this.skillManager.getPromptSkills(),
        });
        const loaded = await this.sessionStore.loadSession(runtime.sessionId);
        this.postToRuntime(runtime, {
          type: "session_loaded",
          sessionId: runtime.sessionId,
          events: loaded?.events ?? [],
        });
        this.postToRuntime(runtime, { type: "balance", balance: this.balance });
        runtime.webviewReady = true;
        for (const context of runtime.pendingContexts.splice(0)) {
          this.postToRuntime(runtime, { type: "context_added", context });
        }
        void this.refreshBalance(config, apiKey);
        break;
      }
      case "send_prompt": {
        await this.runPrompt(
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
        this.resolveQuestion(runtime, message.requestId, normalizeQuestionResponse(message.response));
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
          const details = await this.sessionStore.getSessionDetails(runtime.sessionId);
          this.postToRuntime(runtime, { type: "session_details", details });
        } catch (error) {
          this.postToRuntime(runtime, {
            type: "notice",
            level: "error",
            message: `读取会话详情失败：${error instanceof Error ? error.message : String(error)}`,
          });
        }
        break;
      }
      case "export_html": {
        await this.exportHtml(runtime, String(message.bodyHtml ?? ""));
        break;
      }
      case "open_context": {
        await this.openContext(runtime, message.context);
        break;
      }
      case "open_url": {
        const url = String(message.url ?? "").trim();
        if (/^https?:\/\//i.test(url)) {
          await this.openUrlInSimpleBrowser(runtime, url);
        }
        break;
      }
      default:
        break;
    }
  }

  private async deleteSession(sessionId: string): Promise<void> {
    await this.ensureInitialized();
    const runtime = this.runtimes.get(sessionId);
    if (runtime?.busy) {
      this.notifyHistory("error", "该会话正在运行，请先停止或等待完成后再删除");
      this.broadcastSessionList();
      return;
    }
    try {
      await this.sessionStore.deleteSession(sessionId);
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
      await this.closeBrowserSession(sessionId);
      this.broadcastSessionList();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[sessions] 删除会话失败：${message}`);
      this.notifyHistory("error", `删除会话失败：${message}`);
      this.broadcastSessionList();
    }
  }

  private async renameSession(sessionId: string, title: string): Promise<void> {
    await this.ensureInitialized();
    try {
      await this.sessionStore.renameSession(sessionId, title);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[sessions] 重命名会话失败：${message}`);
      this.notifyHistory("error", `重命名会话失败：${message}`);
    }
    this.broadcastSessionList();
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
    for (const runtime of this.runtimes.values()) {
      this.postToRuntime(runtime, { type: "balance", balance });
    }
  }

  private async runPrompt(
    runtime: SessionRuntime,
    text: string,
    images: ImageAttachment[] = [],
    contexts: ChatContextItem[] = [],
  ): Promise<void> {
    if (runtime.busy) {
      return;
    }
    const input = String(text ?? "").trim();
    if (!input && images.length === 0 && contexts.length === 0) {
      return;
    }

    runtime.busy = true;
    const runId = ++runtime.runSeq;
    const abortController = new AbortController();
    runtime.abortController = abortController;
    const startedAt = Date.now();
    const run = this.executePrompt(
      runtime,
      runId,
      input,
      images,
      contexts,
      startedAt,
      abortController,
    );
    runtime.activeRunPromise = run;
    try {
      await run;
    } finally {
      if (runtime.activeRunPromise === run) {
        runtime.activeRunPromise = undefined;
      }
    }
  }

  private async executePrompt(
    runtime: SessionRuntime,
    runId: number,
    input: string,
    images: ImageAttachment[],
    contexts: ChatContextItem[],
    startedAt: number,
    abortController: AbortController,
  ): Promise<void> {
    const sessionId = runtime.sessionId;
    let modelLabel = "";
    let activeConfig: AgentConfig | undefined;
    let activeApiKey: string | undefined;
    let persistenceWarned = false;
    let turnId = "";
    let ended = false;
    let currentStep: BuildingStep | undefined;
    const persistTasks: Promise<void>[] = [];

    const reportPersistError = (error: unknown): void => {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[storage] 写入会话失败：${message}`);
      if (!persistenceWarned) {
        persistenceWarned = true;
        this.postToRuntime(runtime, {
          type: "notice",
          level: "error",
          message: `持久化写入失败：${message}。本次对话仍可继续，但重启后可能丢失记录。`,
        });
      }
    };

    const enqueuePersist = (task: () => Promise<void>): void => {
      persistTasks.push(task().catch(reportPersistError));
    };

    const ensureStep = (now: number): BuildingStep => {
      if (!currentStep) {
        currentStep = { index: 0, startedAt: now, reasoning: "", content: "", toolCalls: [] };
      }
      return currentStep;
    };

    const closeStep = (endedAt: number, interrupted: boolean): void => {
      if (!currentStep) {
        return;
      }
      const step = currentStep;
      currentStep = undefined;
      if (!step.reasoning && !step.content && step.toolCalls.length === 0) {
        return;
      }
      const toolCalls: SessionToolCallRecord[] = step.toolCalls.map((tool) => ({
        id: tool.id,
        name: tool.name,
        arguments: tool.arguments,
        status: tool.status ?? "error",
        result:
          tool.result ??
          JSON.stringify({ error: interrupted ? "已中止" : "工具未返回结果" }),
        ...(tool.images && tool.images.length > 0 ? { images: tool.images } : {}),
        ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
        endedAt: tool.endedAt ?? endedAt,
      }));
      const record: SessionStepRecord = {
        type: "step",
        turnId,
        index: step.index,
        startedAt: step.startedAt,
        endedAt,
        ...(step.reasoning ? { reasoning: step.reasoning } : {}),
        ...(step.content ? { content: step.content } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(step.usage ? { usage: step.usage } : {}),
        ...(step.generationMs !== undefined ? { generationMs: step.generationMs } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      };
      enqueuePersist(() => this.sessionStore.appendStep(sessionId, record));
    };

    const persistTurnEnd = (
      ts: number,
      finishReason: "completed" | "max_steps" | "aborted" | "error",
      error: string | undefined,
      meta: TurnMeta | undefined,
    ): void => {
      if (!turnId || ended) {
        return;
      }
      ended = true;
      const record: SessionTurnEndRecord = {
        type: "turn_end",
        turnId,
        ts,
        finishReason,
        ...(error ? { error } : {}),
        ...(meta ? { meta } : {}),
      };
      enqueuePersist(() => this.sessionStore.appendTurnEnd(sessionId, record));
    };

    const onEvent = (event: AgentEvent): void => {
      if (runId !== runtime.runSeq) {
        return;
      }
      const now = Date.now();
      let outputEvent: AgentEvent = event;
      let persistedMeta: TurnMeta | undefined;
      if (event.type === "done" || event.type === "aborted" || event.type === "error") {
        persistedMeta = event.meta ?? {
          model: modelLabel || "未知模型",
          elapsedMs: now - startedAt,
          timestamp: now,
        };
        outputEvent = { ...event, meta: persistedMeta };
      }

      switch (event.type) {
        case "assistant_start": {
          closeStep(now, false);
          currentStep = {
            index: event.step,
            startedAt: now,
            reasoning: "",
            content: "",
            toolCalls: [],
          };
          break;
        }
        case "reasoning_delta": {
          ensureStep(now).reasoning += event.delta;
          break;
        }
        case "text_delta": {
          ensureStep(now).content += event.delta;
          break;
        }
        case "step_usage": {
          const step = ensureStep(now);
          step.usage = event.usage;
          step.generationMs = Math.max(0, now - step.startedAt);
          break;
        }
        case "tool_start": {
          const step = ensureStep(now);
          const existing = step.toolCalls.find((tool) => tool.id === event.call.id);
          if (existing) {
            existing.name = event.call.name;
            existing.arguments = event.call.arguments;
            existing.startedAt = now;
          } else {
            step.toolCalls.push({
              id: event.call.id,
              name: event.call.name,
              arguments: event.call.arguments,
              startedAt: now,
            });
          }
          break;
        }
        case "tool_result": {
          const step = ensureStep(now);
          const status: "done" | "error" = event.ok ? "done" : "error";
          const existing = step.toolCalls.find((tool) => tool.id === event.callId);
          if (existing) {
            existing.status = status;
            existing.result = event.content;
            if (event.images && event.images.length > 0) {
              existing.images = event.images;
            }
            if (event.arguments) {
              existing.arguments = event.arguments;
            }
            existing.endedAt = now;
          } else {
            step.toolCalls.push({
              id: event.callId,
              name: event.name,
              arguments: event.arguments ?? {},
              status,
              result: event.content,
              ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
              endedAt: now,
            });
          }
          break;
        }
        case "done": {
          closeStep(now, false);
          persistTurnEnd(persistedMeta?.timestamp ?? now, event.finishReason, undefined, persistedMeta);
          break;
        }
        case "aborted": {
          closeStep(now, true);
          persistTurnEnd(persistedMeta?.timestamp ?? now, "aborted", undefined, persistedMeta);
          break;
        }
        case "error": {
          closeStep(now, true);
          persistTurnEnd(
            persistedMeta?.timestamp ?? now,
            "error",
            event.message,
            persistedMeta,
          );
          break;
        }
      }

      if (outputEvent.type === "tool_result" && outputEvent.content.length > MAX_UI_TOOL_RESULT) {
        this.postToRuntime(runtime, {
          type: "agent_event",
          event: {
            ...outputEvent,
            content: `${outputEvent.content.slice(0, MAX_UI_TOOL_RESULT)}\n…(结果已截断)`,
          },
        });
        return;
      }
      this.postToRuntime(runtime, { type: "agent_event", event: outputEvent });
    };

    try {
      await this.ensureInitialized();
      const { config, apiKey, searchApiKey } = await this.configStore.load();
      activeConfig = config;
      activeApiKey = apiKey;
      modelLabel = modelDisplayName(config);
      runtime.turnCounter += 1;
      turnId = `t${runtime.turnCounter}`;
      let shouldGenerateTitle = false;
      let fallbackTitle = "";
      try {
        const result = await this.sessionStore.appendUser(sessionId, {
          turnId,
          ts: startedAt,
          content: input,
          images,
          contexts,
        });
        shouldGenerateTitle = result.created;
        fallbackTitle = result.fallbackTitle;
      } catch (error) {
        reportPersistError(error);
      }
      this.broadcastSessionList();
      if (shouldGenerateTitle) {
        const titleSeed =
          input ||
          contexts
            .map((context) =>
              context.kind === "file"
                ? context.path
                : `${context.path}:${context.startLine}-${context.endLine}`,
            )
            .join("、");
        void this.generateSessionTitle(sessionId, fallbackTitle, titleSeed, config, apiKey);
      }

      const capabilities = this.buildCapabilities(
        config,
        apiKey,
        searchApiKey,
        runtime.sessionId,
      );
      runtime.toolkit.setCapabilities(capabilities);
      runtime.session.setSystemPrompt(this.buildSystemPromptFromCapabilities(capabilities));
      runtime.session.setSupportsVision(config.supportsVision);
      runtime.session.setContextWindow(config.contextWindow);
      if (images.length > 0 && !config.supportsVision) {
        this.postToRuntime(runtime, {
          type: "notice",
          level: "info",
          message: `当前模型未启用视觉输入，本轮 ${images.length} 张图片已对模型省略；可在模型设置中开启“支持图片输入（视觉）”。`,
        });
      }
      const host = new VsCodeAgentHost(
        (request) => this.requestApproval(runtime, request),
        (request) => this.requestQuestion(runtime, request),
        this.output,
        (dataUrl, name) => this.normalizeImageForModel(runtime, dataUrl, name),
      );
      const debugPrompt = process.env.NATIVE_AGENT_DEBUG_PROMPT === "1";
      const model = createModelClient(
        config,
        apiKey,
        debugPrompt ? (line) => this.output.appendLine(line) : undefined,
      );
      this.output.appendLine(
        `[run ${runId}] session=${sessionId} provider=${config.provider} model=${config.model} search=${config.searchProvider} vision=${config.supportsVision} images=${images.length} contexts=${contexts.length} prompt=${JSON.stringify(input.slice(0, 120))}`,
      );
      const modelInput = await this.expandSkillCommand(input);
      await runtime.session.send(
        buildUserPromptWithContext(modelInput, contexts),
        {
          host,
          model,
          signal: abortController.signal,
          onEvent,
        },
        images,
      );
    } catch (error) {
      if (runId === runtime.runSeq) {
        const finishedAt = Date.now();
        const message = error instanceof Error ? error.message : String(error);
        const meta: TurnMeta = {
          model: modelLabel || "未知模型",
          elapsedMs: finishedAt - startedAt,
          timestamp: finishedAt,
        };
        this.output.appendLine(`[run ${runId}] 运行失败：${message}`);
        this.postToRuntime(runtime, {
          type: "agent_event",
          event: { type: "error", message, meta },
        });
        if (turnId && !ended) {
          closeStep(finishedAt, true);
          persistTurnEnd(finishedAt, "error", message, meta);
        }
      }
    } finally {
      await Promise.allSettled(persistTasks);
      if (runId === runtime.runSeq) {
        runtime.busy = false;
        runtime.abortController = undefined;
        if (activeConfig) {
          void this.refreshBalance(activeConfig, activeApiKey);
        }
        if (!runtime.panel && this.runtimes.get(sessionId) === runtime) {
          this.runtimes.delete(sessionId);
        }
        this.broadcastSessionList();
      }
    }
  }

  private requestApproval(runtime: SessionRuntime, request: ApprovalRequest): Promise<boolean> {
    if (!runtime.panel) {
      return Promise.resolve(false);
    }
    this.output.appendLine(
      `[approval] id=${request.id} session=${runtime.sessionId} tool=${request.toolName} summary=${request.summary}`,
    );
    return new Promise<boolean>((resolve) => {
      runtime.pendingApprovals.set(request.id, resolve);
      this.postToRuntime(runtime, { type: "approval_request", request });
    });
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
    this.postToRuntime(runtime, { type: "approval_resolved", requestId, approved });
  }

  private rejectAllApprovals(runtime: SessionRuntime): void {
    if (runtime.pendingApprovals.size === 0) {
      return;
    }
    const pending = [...runtime.pendingApprovals.entries()];
    runtime.pendingApprovals.clear();
    for (const [requestId, resolve] of pending) {
      resolve(false);
      this.postToRuntime(runtime, { type: "approval_resolved", requestId, approved: false });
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
      this.postToRuntime(runtime, {
        type: "normalize_image_request",
        requestId,
        dataUrl,
        name,
      });
    });
  }

  /** 工具读取图片时复用 Webview 的 canvas 归一化管线，并缓存结果避免重复压缩 */
  private async normalizeImageForModel(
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

  private requestQuestion(
    runtime: SessionRuntime,
    request: UserQuestionRequest,
  ): Promise<UserQuestionResponse> {
    if (!runtime.panel) {
      return Promise.resolve({ status: "cancelled" });
    }
    this.output.appendLine(
      `[question] id=${request.id} session=${runtime.sessionId} questions=${request.questions.length}`,
    );
    return new Promise<UserQuestionResponse>((resolve) => {
      runtime.pendingQuestions.set(request.id, resolve);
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
    this.output.appendLine(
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
      this.output.appendLine(`[question] id=${requestId} session=${runtime.sessionId} status=cancelled`);
      resolve({ status: "cancelled" });
    }
  }

  private async generateSessionTitle(
    sessionId: string,
    fallbackTitle: string,
    input: string,
    config: AgentConfig,
    apiKey: string | undefined,
  ): Promise<void> {
    const promptInput = input.trim();
    if (config.provider === "mock" || !promptInput) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
    try {
      const model = createModelClient({ ...config, searchProvider: "off" }, apiKey);
      const response = await model.complete(
        [
          { role: "system", content: TITLE_SYSTEM_PROMPT },
          { role: "user", content: promptInput.slice(0, 2000) },
        ],
        [],
        { signal: controller.signal },
      );
      if (!response.text.trim()) {
        this.output.appendLine(`[title] session=${sessionId} 模型未返回标题内容，保留默认标题`);
        return;
      }
      const applied = await this.sessionStore.applyGeneratedTitle(
        sessionId,
        fallbackTitle,
        response.text,
      );
      if (applied) {
        this.output.appendLine(`[title] session=${sessionId} 已用当前模型生成标题：${applied}`);
        this.broadcastSessionList();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(
        `[title] session=${sessionId} 生成会话标题失败，保留默认标题：${message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async saveConfig(input: SaveConfigInput): Promise<void> {
    try {
      const { config, apiKey, searchApiKey } = await this.configStore.save(input);
      const publicConfig = toPublicConfig(config, apiKey, searchApiKey);
      this.post("settings", { type: "config_saved", config: publicConfig });
      for (const runtime of this.runtimes.values()) {
        this.postToRuntime(runtime, { type: "config_saved", config: publicConfig });
      }
      void this.refreshBalance(config, apiKey);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[config] 保存设置失败：${message}`);
      this.post("settings", {
        type: "notice",
        level: "error",
        message: `保存设置失败：${message}`,
      });
      for (const runtime of this.runtimes.values()) {
        this.postToRuntime(runtime, {
          type: "notice",
          level: "error",
          message: `保存设置失败：${message}`,
        });
      }
    }
  }

  private async exportHtml(runtime: SessionRuntime, bodyHtml: string): Promise<void> {
    if (!bodyHtml.trim()) {
      this.postToRuntime(runtime, {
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
      this.postToRuntime(runtime, {
        type: "notice",
        level: "info",
        message: `对话已导出：${target.fsPath}`,
      });
    } catch (error) {
      this.postToRuntime(runtime, {
        type: "notice",
        level: "error",
        message: `导出失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  private getHtml(webview: vscode.Webview, kind: WebviewKind, sessionId?: string): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview.css"),
    );
    const katexStyleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "katex.min.css"),
    );
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    const sessionAttr = sessionId ? ` data-session-id="${sessionId}"` : "";

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <link rel="stylesheet" href="${katexStyleUri.toString()}" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>Native Agent POC</title>
</head>
<body>
  <div id="root" data-view="${kind}"${sessionAttr}></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}

class NativeAgentViewProvider implements vscode.WebviewViewProvider {
  constructor(
    private readonly controller: NativeAgentController,
    private readonly kind: ViewKind,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.controller.resolveView(this.kind, webviewView);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Native Agent POC");
  const controller = new NativeAgentController(context, output);
  const webviewOptions = { webviewOptions: { retainContextWhenHidden: true } };
  void controller.restoreCopilotChatOnStartup().catch((error) => {
    output.appendLine(
      `[config] 恢复 Copilot Chat 设置失败：${error instanceof Error ? error.message : String(error)}`,
    );
  });

  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider(
      HISTORY_VIEW_TYPE,
      new NativeAgentViewProvider(controller, "history"),
      webviewOptions,
    ),
    vscode.window.registerWebviewViewProvider(
      SETTINGS_VIEW_TYPE,
      new NativeAgentViewProvider(controller, "settings"),
      webviewOptions,
    ),
    vscode.window.registerWebviewViewProvider(
      CAPABILITIES_VIEW_TYPE,
      new NativeAgentViewProvider(controller, "capabilities"),
      webviewOptions,
    ),
    { dispose: () => controller.dispose() },
    vscode.window.registerWebviewPanelSerializer(SESSION_VIEW_TYPE, {
      deserializeWebviewPanel: async (panel, state) => {
        const sessionId = (state as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sessionId !== "string" || !isSafeFileId(sessionId)) {
          panel.dispose();
          return;
        }
        await controller.reviveSessionPanel(panel, sessionId);
      },
    }),
    vscode.window.registerWebviewPanelSerializer(BROWSER_VIEW_TYPE, {
      deserializeWebviewPanel: async (panel, state) => {
        const sessionId = (state as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sessionId !== "string" || !isSafeFileId(sessionId)) {
          panel.dispose();
          return;
        }
        controller.reviveBrowserPanel(panel, sessionId);
      },
    }),
    vscode.commands.registerCommand("nativeAgent.newSession", () => {
      void controller.createNewSession();
    }),
    vscode.commands.registerCommand("nativeAgent.openBrowser", () => {
      void controller.openManualBrowser();
    }),
    vscode.commands.registerCommand("nativeAgent.addFileContext", (uri?: vscode.Uri) => {
      void controller.addFileContext(uri);
    }),
    vscode.commands.registerCommand("nativeAgent.addSelectionContext", () => {
      void controller.addSelectionContext();
    }),
    vscode.commands.registerCommand("nativeAgent.openSettings", async () => {
      await vscode.commands
        .executeCommand("nativeAgent.settings.focus")
        .then(undefined, () => undefined);
    }),
  );

  output.appendLine(
    process.env.NATIVE_AGENT_DEBUG_PROMPT === "1"
      ? "Native Agent POC activated. [debug] NATIVE_AGENT_DEBUG_PROMPT=1：每次模型请求将输出系统提示词。"
      : "Native Agent POC activated.",
  );
}

export function deactivate(): void {
  // 资源通过 context.subscriptions 释放
}
