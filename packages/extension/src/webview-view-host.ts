import * as crypto from "node:crypto";
import * as vscode from "vscode";
import type { AgentConfig } from "@native-agent/agent-core";
import { listProviderPresets } from "@native-agent/llm";
import type {
  ExtensionToWebviewMessage,
  SaveConfigInput,
  SiwcStatusInfo,
  WebviewToExtensionMessage,
} from "@native-agent/protocol";
import { toPublicConfig, type ConfigStore } from "./config-store";
import type { McpManager } from "./mcp/manager";
import type { SkillManager } from "./skills/manager";

export const HISTORY_VIEW_TYPE = "nativeAgent.history";
export const SETTINGS_VIEW_TYPE = "nativeAgent.settings";
export const CAPABILITIES_VIEW_TYPE = "nativeAgent.capabilities";

export type ViewKind = "history" | "settings" | "capabilities";
export type WebviewKind = "session" | ViewKind;

/** 视图宿主向应用层转发动作的接口：由组合根绑定到各 manager */
export interface WebviewViewActions {
  ensureInitialized(): Promise<void>;
  buildSystemPrompt(config: AgentConfig, apiKey?: string, searchApiKey?: string): string;
  openSession(id: string): Promise<void>;
  createNewSession(): Promise<void>;
  deleteSession(id: string): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  saveConfig(input: SaveConfigInput): Promise<void>;
  getSiwcStatus(): Promise<SiwcStatusInfo>;
  siwcLogin(): Promise<void>;
  siwcLogout(): Promise<void>;
  setBrowserEnabled(enabled: boolean): Promise<void>;
  broadcastSessionList(): void;
  broadcastCapabilities(): void;
}

export interface WebviewViewHostOptions {
  extensionUri: vscode.Uri;
  output: vscode.OutputChannel;
  configStore: ConfigStore;
  mcpManager: McpManager;
  skillManager: SkillManager;
  actions: WebviewViewActions;
}

/**
 * 侧边栏 Webview 宿主：负责 history / settings / capabilities 三个视图的
 * HTML 渲染、消息路由与事件广播，具体业务动作通过 `WebviewViewActions` 交给应用层。
 */
export class WebviewViewHost {
  private readonly views = new Map<ViewKind, vscode.WebviewView>();

  constructor(private readonly options: WebviewViewHostOptions) {}

  resolveView(kind: ViewKind, webviewView: vscode.WebviewView): void {
    this.views.set(kind, webviewView);
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
    };
    webviewView.webview.html = this.renderHtml(webviewView.webview, kind);
    webviewView.webview.onDidReceiveMessage((message: WebviewToExtensionMessage) => {
      void this.onViewMessage(kind, message).catch((error) => {
        this.options.output.appendLine(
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

  hasView(kind: ViewKind): boolean {
    return this.views.has(kind);
  }

  post(kind: ViewKind, message: ExtensionToWebviewMessage): void {
    this.views.get(kind)?.webview.postMessage(message);
  }

  postToHistory(message: ExtensionToWebviewMessage): void {
    this.post("history", message);
  }

  postToRuntime(
    runtime: { panel?: vscode.WebviewPanel },
    message: ExtensionToWebviewMessage,
  ): void {
    runtime.panel?.webview.postMessage(message);
  }

  notifyHistory(level: "info" | "error", message: string): void {
    this.postToHistory({ type: "notice", level, message });
  }

  renderHtml(webview: vscode.Webview, kind: WebviewKind, sessionId?: string): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.options.extensionUri, "dist", "webview.js"),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.options.extensionUri, "dist", "webview.css"),
    );
    const katexStyleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.options.extensionUri, "dist", "katex.min.css"),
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

  private async onViewMessage(
    kind: ViewKind,
    message: WebviewToExtensionMessage,
  ): Promise<void> {
    const { actions, configStore, mcpManager, skillManager } = this.options;
    if (message.type === "init") {
      await actions.ensureInitialized();
      const { config, apiKey, searchApiKey } = await configStore.load();
      const siwc = kind === "settings" ? await actions.getSiwcStatus() : undefined;
      this.post(kind, {
        type: "init",
        config: toPublicConfig(config, apiKey, searchApiKey),
        providers: listProviderPresets(),
        busy: false,
        systemPrompt: actions.buildSystemPrompt(config, apiKey, searchApiKey),
        skills: skillManager.getPromptSkills(),
        ...(siwc ? { siwc } : {}),
      });
      if (kind === "history") {
        actions.broadcastSessionList();
      }
      if (kind === "capabilities") {
        actions.broadcastCapabilities();
      }
      return;
    }
    if (kind === "history") {
      switch (message.type) {
        case "open_session": {
          await actions.openSession(message.id);
          break;
        }
        case "new_session": {
          await actions.createNewSession();
          break;
        }
        case "delete_session": {
          await actions.deleteSession(message.id);
          break;
        }
        case "rename_session": {
          await actions.renameSession(message.id, message.title);
          break;
        }
        default:
          break;
      }
      return;
    }
    if (kind === "settings") {
      switch (message.type) {
        case "save_config":
          await actions.saveConfig(message.config);
          return;
        case "siwc_login":
          await actions.siwcLogin();
          return;
        case "siwc_logout":
          await actions.siwcLogout();
          return;
        case "open_url": {
          const url = String(message.url ?? "").trim();
          if (/^https?:\/\//i.test(url)) {
            await vscode.env.openExternal(vscode.Uri.parse(url));
          }
          return;
        }
        default:
          return;
      }
    }
    if (kind === "capabilities") {
      await actions.ensureInitialized();
      try {
        switch (message.type) {
          case "save_mcp_config": {
            await mcpManager.saveCustomConfig(message.configJson);
            this.post("capabilities", {
              type: "notice",
              level: "info",
              message: "MCP 配置已保存并重新连接",
            });
            break;
          }
          case "set_mcp_enabled": {
            await mcpManager.setEnabled(message.name, message.enabled);
            break;
          }
          case "refresh_mcp": {
            await mcpManager.refresh();
            this.post("capabilities", {
              type: "notice",
              level: "info",
              message: "MCP 连接已刷新",
            });
            break;
          }
          case "set_browser_enabled": {
            await actions.setBrowserEnabled(message.enabled);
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
            await skillManager.setEnabled(message.name, message.enabled);
            break;
          }
          case "refresh_skills": {
            await skillManager.refresh();
            this.post("capabilities", {
              type: "notice",
              level: "info",
              message: "技能列表已刷新",
            });
            break;
          }
          case "read_skill": {
            const result = await skillManager.getContent(message.name);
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
      actions.broadcastCapabilities();
    }
  }
}

/** VS Code 视图提供器：把单个侧边栏视图绑定到 WebviewViewHost */
export class WebviewViewProvider implements vscode.WebviewViewProvider {
  constructor(
    private readonly host: WebviewViewHost,
    private readonly kind: ViewKind,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.host.resolveView(this.kind, webviewView);
  }
}
