import * as vscode from "vscode";
import * as crypto from "node:crypto";
import {
  AgentSession,
  buildDefaultSystemPrompt,
  coreTools,
  createModelClient,
  createSearchProvider,
  defaultTools,
  type AgentConfig,
  type AgentEvent,
  type ApprovalRequest,
  type ExtensionToWebviewMessage,
  type ImageAttachment,
  type ProviderBalance,
  type PublicConfig,
  type SaveConfigInput,
  type SearchProviderId,
  type WebviewToExtensionMessage,
} from "../../agent-core/src/index";
import { describeRuntimeEnvironment, VsCodeAgentHost } from "./host";
import { fetchProviderBalance } from "./balance";

const CONFIG_KEY = "nativeAgent.config";
const API_KEY_SECRET = "nativeAgent.apiKey";
const SEARCH_API_KEY_SECRET = "nativeAgent.searchApiKey";
const MAX_UI_TOOL_RESULT = 12000;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_DATA_URL_LENGTH = 8 * 1024 * 1024;
const IMAGE_DATA_URL_PATTERN = /^data:image\/[a-z0-9.+-]+;base64,/i;
const CHAT_VIEW_TYPE = "nativeAgent.chat";
const SETTINGS_VIEW_TYPE = "nativeAgent.settings";
type ViewKind = "chat" | "settings";

function normalizeImages(raw: unknown): ImageAttachment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const images: ImageAttachment[] = [];
  for (const item of raw) {
    const dataUrl = (item as { dataUrl?: unknown } | null)?.dataUrl;
    if (typeof dataUrl !== "string" || !IMAGE_DATA_URL_PATTERN.test(dataUrl)) {
      continue;
    }
    if (dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
      continue;
    }
    const name = (item as { name?: unknown } | null)?.name;
    images.push(
      typeof name === "string" && name ? { dataUrl, name: name.slice(0, 120) } : { dataUrl },
    );
    if (images.length >= MAX_IMAGES_PER_MESSAGE) {
      break;
    }
  }
  return images;
}

const DEFAULT_CONFIG: AgentConfig = {
  provider: "mock",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  searchProvider: "deepseek",
  disableCopilotChat: true,
};

const DISABLE_AI_FEATURES_SETTING = "chat.disableAIFeatures";

async function loadConfig(
  context: vscode.ExtensionContext,
): Promise<{ config: AgentConfig; apiKey?: string; searchApiKey?: string }> {
  const stored = context.globalState.get<Partial<AgentConfig>>(CONFIG_KEY);
  const config: AgentConfig = {
    provider: stored?.provider === "openai" ? "openai" : "mock",
    baseUrl:
      typeof stored?.baseUrl === "string" && stored.baseUrl.trim()
        ? stored.baseUrl.trim()
        : DEFAULT_CONFIG.baseUrl,
    model:
      typeof stored?.model === "string" && stored.model.trim()
        ? stored.model.trim()
        : DEFAULT_CONFIG.model,
    searchProvider: stored?.searchProvider === "off" ? "off" : "deepseek",
    disableCopilotChat: stored?.disableCopilotChat !== false,
  };
  const apiKey = await context.secrets.get(API_KEY_SECRET);
  const searchApiKey = await context.secrets.get(SEARCH_API_KEY_SECRET);
  return { config, apiKey, searchApiKey };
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

class NativeAgentController {
  private readonly views = new Map<ViewKind, vscode.WebviewView>();
  private readonly systemPrompt = buildDefaultSystemPrompt({
    environment: describeRuntimeEnvironment(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath),
  });
  private readonly session = new AgentSession({
    tools: defaultTools,
    systemPrompt: this.systemPrompt,
  });
  private readonly pendingApprovals = new Map<string, (approved: boolean) => void>();
  private abortController?: AbortController;
  private busy = false;
  private runSeq = 0;
  private balanceSeq = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {}

  resolveView(kind: ViewKind, webviewView: vscode.WebviewView): void {
    this.views.set(kind, webviewView);
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview, kind);
    webviewView.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
      void this.onMessage(kind, message);
    });
    webviewView.onDidDispose(() => {
      if (this.views.get(kind) === webviewView) {
        this.views.delete(kind);
      }
      if (kind === "chat") {
        this.abortController?.abort();
        this.rejectAllApprovals();
      }
    });
  }

  resetFromCommand(): void {
    this.resetSession();
  }

  async applyCopilotChatSettingOnStartup(): Promise<void> {
    const { config } = await loadConfig(this.context);
    await this.applyCopilotChatSetting(config.disableCopilotChat);
  }

  private async applyCopilotChatSetting(disabled: boolean): Promise<void> {
    const configuration = vscode.workspace.getConfiguration();
    if (configuration.inspect<boolean>(DISABLE_AI_FEATURES_SETTING)?.globalValue === disabled) {
      return;
    }
    try {
      await configuration.update(
        DISABLE_AI_FEATURES_SETTING,
        disabled,
        vscode.ConfigurationTarget.Global,
      );
      this.output.appendLine(`[config] ${DISABLE_AI_FEATURES_SETTING}=${disabled}`);
    } catch (error) {
      this.output.appendLine(
        `[config] 更新 ${DISABLE_AI_FEATURES_SETTING} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private post(kind: ViewKind, message: ExtensionToWebviewMessage): void {
    this.views.get(kind)?.webview.postMessage(message);
  }

  private async onMessage(kind: ViewKind, message: WebviewToExtensionMessage): Promise<void> {
    switch (message.type) {
      case "init": {
        const { config, apiKey, searchApiKey } = await loadConfig(this.context);
        this.post(kind, {
          type: "init",
          config: toPublicConfig(config, apiKey, searchApiKey),
          busy: this.busy,
          systemPrompt: this.systemPrompt,
        });
        if (kind === "chat") {
          void this.refreshBalance(config, apiKey);
        }
        break;
      }
      case "send_prompt": {
        await this.runPrompt(message.text, normalizeImages(message.images));
        break;
      }
      case "approval_response": {
        this.resolveApproval(message.requestId, Boolean(message.approved));
        break;
      }
      case "abort": {
        this.abortController?.abort();
        this.rejectAllApprovals();
        break;
      }
      case "new_session": {
        this.resetSession();
        break;
      }
      case "save_config": {
        await this.saveConfig(message.config);
        break;
      }
      case "open_url": {
        const url = String(message.url ?? "").trim();
        if (/^https?:\/\//i.test(url)) {
          await vscode.env.openExternal(vscode.Uri.parse(url));
        }
        break;
      }
    }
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
    this.post("chat", { type: "balance", balance });
  }

  private async runPrompt(text: string, images: ImageAttachment[] = []): Promise<void> {
    if (this.busy) {
      return;
    }
    const input = String(text ?? "").trim();
    if (!input && images.length === 0) {
      return;
    }

    this.busy = true;
    const runId = ++this.runSeq;
    this.abortController = new AbortController();
    const startedAt = Date.now();
    let modelLabel = "";
    let activeConfig: AgentConfig | undefined;
    let activeApiKey: string | undefined;

    const onEvent = (event: AgentEvent): void => {
      if (runId !== this.runSeq) {
        return;
      }
      let outputEvent = event;
      if (
        (event.type === "done" || event.type === "aborted" || event.type === "error") &&
        event.meta === undefined
      ) {
        const finishedAt = Date.now();
        outputEvent = {
          ...event,
          meta: {
            model: modelLabel || "未知模型",
            elapsedMs: finishedAt - startedAt,
            timestamp: finishedAt,
          },
        };
      }
      if (outputEvent.type === "tool_result" && outputEvent.content.length > MAX_UI_TOOL_RESULT) {
        this.post("chat", {
          type: "agent_event",
          event: {
            ...outputEvent,
            content: `${outputEvent.content.slice(0, MAX_UI_TOOL_RESULT)}\n…(结果已截断)`,
          },
        });
        return;
      }
      this.post("chat", { type: "agent_event", event: outputEvent });
    };

    try {
      const { config, apiKey, searchApiKey } = await loadConfig(this.context);
      activeConfig = config;
      activeApiKey = apiKey;
      modelLabel = modelDisplayName(config);
      this.session.setTools(config.searchProvider === "off" ? coreTools : defaultTools);
      const searchProvider = createSearchProvider(
        config.searchProvider,
        searchApiKey?.trim() || apiKey,
      );
      const host = new VsCodeAgentHost(
        (request) => this.requestApproval(request),
        this.output,
        searchProvider,
      );
      const debugPrompt = process.env.NATIVE_AGENT_DEBUG_PROMPT === "1";
      const model = createModelClient(
        config,
        apiKey,
        debugPrompt ? (line) => this.output.appendLine(line) : undefined,
      );
      this.output.appendLine(
        `[run ${runId}] provider=${config.provider} model=${config.model} search=${config.searchProvider} images=${images.length} prompt=${JSON.stringify(input.slice(0, 120))}`,
      );
      await this.session.send(
        input,
        {
          host,
          model,
          signal: this.abortController.signal,
          onEvent,
        },
        images,
      );
    } catch (error) {
      if (runId === this.runSeq) {
        const finishedAt = Date.now();
        this.post("chat", {
          type: "agent_event",
          event: {
            type: "error",
            message: error instanceof Error ? error.message : String(error),
            meta: {
              model: modelLabel || "未知模型",
              elapsedMs: finishedAt - startedAt,
              timestamp: finishedAt,
            },
          },
        });
      }
    } finally {
      if (runId === this.runSeq) {
        this.busy = false;
        this.abortController = undefined;
        if (activeConfig) {
          void this.refreshBalance(activeConfig, activeApiKey);
        }
      }
    }
  }

  private resetSession(): void {
    this.runSeq++;
    this.abortController?.abort();
    this.abortController = undefined;
    this.rejectAllApprovals();
    this.busy = false;
    this.session.reset();
    this.post("chat", { type: "session_reset" });
  }

  private requestApproval(request: ApprovalRequest): Promise<boolean> {
    if (!this.views.has("chat")) {
      return Promise.resolve(false);
    }
    this.output.appendLine(
      `[approval] id=${request.id} tool=${request.toolName} summary=${request.summary}`,
    );
    return new Promise<boolean>((resolve) => {
      this.pendingApprovals.set(request.id, resolve);
      this.post("chat", { type: "approval_request", request });
    });
  }

  private resolveApproval(requestId: string, approved: boolean): void {
    const resolve = this.pendingApprovals.get(requestId);
    if (!resolve) {
      return;
    }
    this.pendingApprovals.delete(requestId);
    resolve(approved);
    this.post("chat", { type: "approval_resolved", requestId, approved });
  }

  private rejectAllApprovals(): void {
    if (this.pendingApprovals.size === 0) {
      return;
    }
    const pending = [...this.pendingApprovals.entries()];
    this.pendingApprovals.clear();
    for (const [requestId, resolve] of pending) {
      resolve(false);
      this.post("chat", { type: "approval_resolved", requestId, approved: false });
    }
  }

  private async saveConfig(input: SaveConfigInput): Promise<void> {
    const provider = input.provider === "openai" ? "openai" : "mock";
    const searchProvider: SearchProviderId =
      input.searchProvider === "off" ? "off" : "deepseek";
    const config: AgentConfig = {
      provider,
      baseUrl: String(input.baseUrl ?? "").trim() || DEFAULT_CONFIG.baseUrl,
      model: String(input.model ?? "").trim() || DEFAULT_CONFIG.model,
      searchProvider,
      disableCopilotChat: input.disableCopilotChat !== false,
    };
    await this.context.globalState.update(CONFIG_KEY, config);
    await this.applyCopilotChatSetting(config.disableCopilotChat);
    if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      await this.context.secrets.store(API_KEY_SECRET, input.apiKey.trim());
    }
    if (typeof input.searchApiKey === "string" && input.searchApiKey.trim()) {
      await this.context.secrets.store(SEARCH_API_KEY_SECRET, input.searchApiKey.trim());
    }
    const apiKey = await this.context.secrets.get(API_KEY_SECRET);
    const searchApiKey = await this.context.secrets.get(SEARCH_API_KEY_SECRET);
    const publicConfig = toPublicConfig(config, apiKey, searchApiKey);
    this.post("settings", { type: "config_saved", config: publicConfig });
    this.post("chat", { type: "config_saved", config: publicConfig });
    void this.refreshBalance(config, apiKey);
  }

  private getHtml(webview: vscode.Webview, kind: ViewKind): string {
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
  <div id="root" data-view="${kind}"></div>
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
  void controller.applyCopilotChatSettingOnStartup().catch((error) => {
    output.appendLine(
      `[config] 初始化 Copilot Chat 设置失败：${error instanceof Error ? error.message : String(error)}`,
    );
  });

  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider(
      CHAT_VIEW_TYPE,
      new NativeAgentViewProvider(controller, "chat"),
      webviewOptions,
    ),
    vscode.window.registerWebviewViewProvider(
      SETTINGS_VIEW_TYPE,
      new NativeAgentViewProvider(controller, "settings"),
      webviewOptions,
    ),
    vscode.commands.registerCommand("nativeAgent.newSession", () => {
      controller.resetFromCommand();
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
