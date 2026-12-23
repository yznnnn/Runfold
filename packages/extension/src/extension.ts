import * as vscode from "vscode";
import * as crypto from "node:crypto";
import {
  AgentSession,
  coreTools,
  createModelClient,
  createSearchProvider,
  defaultTools,
  type AgentConfig,
  type AgentEvent,
  type ApprovalRequest,
  type ExtensionToWebviewMessage,
  type ImageAttachment,
  type PublicConfig,
  type SaveConfigInput,
  type SearchProviderId,
  type WebviewToExtensionMessage,
} from "../../agent-core/src/index";
import { VsCodeAgentHost } from "./host";

const CONFIG_KEY = "nativeAgent.config";
const API_KEY_SECRET = "nativeAgent.apiKey";
const SEARCH_API_KEY_SECRET = "nativeAgent.searchApiKey";
const MAX_UI_TOOL_RESULT = 12000;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_DATA_URL_LENGTH = 8 * 1024 * 1024;
const IMAGE_DATA_URL_PATTERN = /^data:image\/[a-z0-9.+-]+;base64,/i;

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
};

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

class NativeAgentViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "nativeAgent.chat";

  private view?: vscode.WebviewView;
  private readonly session = new AgentSession({ tools: defaultTools });
  private readonly pendingApprovals = new Map<string, (approved: boolean) => void>();
  private abortController?: AbortController;
  private busy = false;
  private runSeq = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    void loadConfig(this.context).then(({ config }) => {
      if (this.view === webviewView) {
        webviewView.title = modelDisplayName(config);
      }
    });
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
      void this.onMessage(message);
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
      }
      this.abortController?.abort();
      this.rejectAllApprovals();
    });
  }

  resetFromCommand(): void {
    this.resetSession();
  }

  openSettings(): void {
    this.post({ type: "open_settings" });
  }

  private post(message: ExtensionToWebviewMessage): void {
    this.view?.webview.postMessage(message);
  }

  private async onMessage(message: WebviewToExtensionMessage): Promise<void> {
    switch (message.type) {
      case "init": {
        const { config, apiKey, searchApiKey } = await loadConfig(this.context);
        this.updateViewTitle(config);
        this.post({
          type: "init",
          config: toPublicConfig(config, apiKey, searchApiKey),
          busy: this.busy,
        });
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
        this.post({
          type: "agent_event",
          event: {
            ...outputEvent,
            content: `${outputEvent.content.slice(0, MAX_UI_TOOL_RESULT)}\n…(结果已截断)`,
          },
        });
        return;
      }
      this.post({ type: "agent_event", event: outputEvent });
    };

    try {
      const { config, apiKey, searchApiKey } = await loadConfig(this.context);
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
      const model = createModelClient(config, apiKey);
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
        this.post({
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
    this.post({ type: "session_reset" });
  }

  private requestApproval(request: ApprovalRequest): Promise<boolean> {
    if (!this.view) {
      return Promise.resolve(false);
    }
    this.output.appendLine(
      `[approval] id=${request.id} tool=${request.toolName} summary=${request.summary}`,
    );
    return new Promise<boolean>((resolve) => {
      this.pendingApprovals.set(request.id, resolve);
      this.post({ type: "approval_request", request });
    });
  }

  private resolveApproval(requestId: string, approved: boolean): void {
    const resolve = this.pendingApprovals.get(requestId);
    if (!resolve) {
      return;
    }
    this.pendingApprovals.delete(requestId);
    resolve(approved);
    this.post({ type: "approval_resolved", requestId, approved });
  }

  private rejectAllApprovals(): void {
    if (this.pendingApprovals.size === 0) {
      return;
    }
    const pending = [...this.pendingApprovals.entries()];
    this.pendingApprovals.clear();
    for (const [requestId, resolve] of pending) {
      resolve(false);
      this.post({ type: "approval_resolved", requestId, approved: false });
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
    };
    await this.context.globalState.update(CONFIG_KEY, config);
    if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      await this.context.secrets.store(API_KEY_SECRET, input.apiKey.trim());
    }
    if (typeof input.searchApiKey === "string" && input.searchApiKey.trim()) {
      await this.context.secrets.store(SEARCH_API_KEY_SECRET, input.searchApiKey.trim());
    }
    const apiKey = await this.context.secrets.get(API_KEY_SECRET);
    const searchApiKey = await this.context.secrets.get(SEARCH_API_KEY_SECRET);
    this.updateViewTitle(config);
    this.post({
      type: "config_saved",
      config: toPublicConfig(config, apiKey, searchApiKey),
    });
  }

  private updateViewTitle(config: AgentConfig): void {
    if (this.view) {
      this.view.title = modelDisplayName(config);
    }
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview.css"),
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
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>Native Agent POC</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Native Agent POC");
  const provider = new NativeAgentViewProvider(context, output);

  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider(NativeAgentViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("nativeAgent.newSession", () => {
      provider.resetFromCommand();
    }),
    vscode.commands.registerCommand("nativeAgent.openSettings", async () => {
      await vscode.commands.executeCommand("nativeAgent.chat.focus").then(undefined, () => undefined);
      provider.openSettings();
    }),
  );

  output.appendLine("Native Agent POC activated.");
}

export function deactivate(): void {
  // 资源通过 context.subscriptions 释放
}
