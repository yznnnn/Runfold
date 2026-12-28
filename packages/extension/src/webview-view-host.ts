import * as vscode from "vscode";
import type { AgentConfig } from "@runfold/agent-core";
import type {
  ExtensionToWebviewMessage,
  ModelSourceInfo,
  ProviderPresetInfo,
  SaveGlobalSettingsInput,
  HttpsCertificateInfo,
  InstanceConfigPatch,
  InstanceInfo,
  SaveSourceInput,
  SiwcStatusInfo,
  SpeechLanguage,
  SpeechStatusInfo,
  WebviewToExtensionMessage,
} from "@runfold/protocol";
import { toPublicConfig, type ConfigStore } from "./config-store";
import type { McpManager } from "./mcp/manager";
import { renderWebviewHtml } from "./panels/html.ts";
import type { SkillManager } from "./skills/manager";

export const HISTORY_VIEW_TYPE = "runfold.history";

export type ViewKind = "history";
export type WebviewKind = "session" | ViewKind;

/** 视图宿主向应用层转发动作的接口：由组合根绑定到各 manager */
export interface WebviewViewActions {
  ensureInitialized(): Promise<void>;
  buildSystemPrompt(config: AgentConfig, searchApiKey?: string): string;
  openSession(id: string): Promise<void>;
  createNewSession(): Promise<void>;
  deleteSession(id: string): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  saveSource(input: SaveSourceInput): Promise<void>;
  duplicateSource(id: string): Promise<void>;
  deleteSource(id: string): Promise<void>;
  saveGlobalSettings(input: SaveGlobalSettingsInput): Promise<void>;
  /** 当前厂商预设（已合并动态获取的模型列表） */
  getProviders(): readonly ProviderPresetInfo[];
  /** 当前模型来源列表（含剩余额度摘要），并触发额度异步刷新 */
  getSources(): Promise<ModelSourceInfo[]>;
  getSiwcStatus(): Promise<SiwcStatusInfo>;
  siwcLogin(): Promise<void>;
  siwcLogout(): Promise<void>;
  setBrowserEnabled(enabled: boolean): Promise<void>;
  getSpeechStatus(): Promise<SpeechStatusInfo>;
  startSpeechDownload(): Promise<void>;
  cancelSpeechDownload(): void;
  chooseSpeechModelDir(): Promise<void>;
  resetSpeechModelDir(): Promise<void>;
  setSpeechLanguage(language: SpeechLanguage): Promise<void>;
  getHttpsCertificate(): Promise<HttpsCertificateInfo>;
  broadcastSessionList(): void;
  broadcastCapabilities(): void;
  getInstanceInfo(): Promise<InstanceInfo>;
  saveInstanceConfig(patch: InstanceConfigPatch): Promise<void>;
  setClientToken(token: string): Promise<void>;
  regenerateServerToken(): Promise<void>;
  reloadWindow(): Promise<void>;
  refreshClientSync(): Promise<void>;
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
 * 侧边栏 Webview 宿主：只承载会话历史视图（内置模型/能力设置抽屉），
 * 负责 HTML 渲染、消息路由与事件广播，具体业务动作通过 `WebviewViewActions` 交给应用层。
 */
export class WebviewViewHost {
  private readonly views = new Map<ViewKind, vscode.WebviewView>();
  private pendingOpenSettings = false;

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

  /** 请求打开设置抽屉；视图尚未加载时等其 init 后再下发，避免消息丢失 */
  requestOpenSettings(): void {
    if (this.views.has("history")) {
      this.post("history", { type: "open_settings" });
      return;
    }
    this.pendingOpenSettings = true;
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
    return renderWebviewHtml({
      webview,
      extensionUri: this.options.extensionUri,
      view: kind,
      title: "Runfold",
      styles: ["katex.min.css", "webview.css"],
      scripts: [{ file: "webview.js" }],
      csp: { "font-src": [webview.cspSource] },
      ...(sessionId ? { data: { "session-id": sessionId } } : {}),
    });
  }

  private async onViewMessage(
    kind: ViewKind,
    message: WebviewToExtensionMessage,
  ): Promise<void> {
    const { actions, configStore, mcpManager, skillManager } = this.options;
    if (message.type === "init") {
      await actions.ensureInitialized();
      const { config, apiKey, searchApiKey } = await configStore.load();
      const siwc = await actions.getSiwcStatus();
      const sources = await actions.getSources();
      const speech = await actions.getSpeechStatus();
      const instance = await actions.getInstanceInfo();
      this.post(kind, {
        type: "init",
        config: toPublicConfig(config, apiKey, searchApiKey),
        providers: actions.getProviders(),
        busy: false,
        systemPrompt: actions.buildSystemPrompt(config, searchApiKey),
        skills: skillManager.getPromptSkills(),
        ...(siwc ? { siwc } : {}),
        sources,
        speech,
        instance,
      });
      actions.broadcastSessionList();
      actions.broadcastCapabilities();
      if (this.pendingOpenSettings) {
        this.pendingOpenSettings = false;
        this.post(kind, { type: "open_settings" });
      }
      return;
    }

    await actions.ensureInitialized();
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
      case "save_source": {
        await actions.saveSource(message.source);
        break;
      }
      case "duplicate_source": {
        await actions.duplicateSource(message.id);
        break;
      }
      case "delete_source": {
        await actions.deleteSource(message.id);
        break;
      }
      case "save_global_settings": {
        await actions.saveGlobalSettings(message.settings);
        break;
      }
      case "siwc_login": {
        await actions.siwcLogin();
        break;
      }
      case "siwc_logout": {
        await actions.siwcLogout();
        break;
      }
      case "get_https_certificate": {
        const certificate = await actions.getHttpsCertificate();
        this.post(kind, { type: "https_certificate", certificate });
        break;
      }
      case "get_instance_info": {
        this.post(kind, { type: "instance_info", instance: await actions.getInstanceInfo() });
        break;
      }
      case "save_instance_config": {
        try {
          await actions.saveInstanceConfig(message.patch);
          this.post(kind, {
            type: "notice",
            level: "info",
            message: "实例配置已保存，请重载窗口后生效",
          });
        } catch (error) {
          this.post(kind, {
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        this.post(kind, { type: "instance_info", instance: await actions.getInstanceInfo() });
        break;
      }
      case "set_client_token": {
        try {
          await actions.setClientToken(message.token);
          this.post(kind, {
            type: "notice",
            level: "info",
            message: "客户端访问令牌已保存，请重载窗口后生效",
          });
        } catch (error) {
          this.post(kind, {
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        this.post(kind, { type: "instance_info", instance: await actions.getInstanceInfo() });
        break;
      }
      case "regenerate_server_token": {
        try {
          await actions.regenerateServerToken();
          this.post(kind, {
            type: "notice",
            level: "info",
            message: "服务器访问令牌已重新生成，请重载窗口后使用新令牌",
          });
        } catch (error) {
          this.post(kind, {
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        this.post(kind, { type: "instance_info", instance: await actions.getInstanceInfo() });
        break;
      }
      case "reload_window": {
        await actions.reloadWindow();
        break;
      }
      case "refresh_client_sync": {
        try {
          await actions.refreshClientSync();
          const instance = await actions.getInstanceInfo();
          this.post(kind, { type: "instance_info", instance });
          if (instance.sync && !instance.sync.online && instance.sync.error) {
            this.post(kind, { type: "notice", level: "error", message: instance.sync.error });
          }
        } catch (error) {
          this.post(kind, {
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }
      case "open_url": {
        const url = String(message.url ?? "").trim();
        if (/^https?:\/\//i.test(url)) {
          await vscode.env.openExternal(vscode.Uri.parse(url));
        }
        break;
      }
      case "download_speech_model":
      case "cancel_speech_download":
      case "choose_speech_model_dir":
      case "reset_speech_model_dir":
      case "set_speech_language": {
        try {
          switch (message.type) {
            case "download_speech_model": {
              await actions.startSpeechDownload();
              break;
            }
            case "cancel_speech_download": {
              actions.cancelSpeechDownload();
              break;
            }
            case "choose_speech_model_dir": {
              await actions.chooseSpeechModelDir();
              break;
            }
            case "reset_speech_model_dir": {
              await actions.resetSpeechModelDir();
              break;
            }
            case "set_speech_language": {
              await actions.setSpeechLanguage(message.language);
              break;
            }
          }
        } catch (error) {
          this.post(kind, {
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }
      case "save_mcp_config":
      case "set_mcp_enabled":
      case "refresh_mcp":
      case "set_browser_enabled":
      case "set_skill_enabled":
      case "refresh_skills":
      case "read_skill": {
        try {
          switch (message.type) {
            case "save_mcp_config": {
              await mcpManager.saveCustomConfig(message.configJson);
              this.post(kind, {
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
              this.post(kind, { type: "notice", level: "info", message: "MCP 连接已刷新" });
              break;
            }
            case "set_browser_enabled": {
              await actions.setBrowserEnabled(message.enabled);
              this.post(kind, {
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
              this.post(kind, { type: "notice", level: "info", message: "技能列表已刷新" });
              break;
            }
            case "read_skill": {
              const result = await skillManager.getContent(message.name);
              this.post(kind, { type: "skill_content", result });
              break;
            }
          }
        } catch (error) {
          this.post(kind, {
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        actions.broadcastCapabilities();
        break;
      }
      default:
        break;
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
