import * as vscode from "vscode";
import type { AgentConfig } from "@runfold/agent-runtime";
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
import { renderWebviewHtml } from "./panels/html.ts";
import { asWebviewPanel } from "./session/panel-adapter.ts";
import {
  toPublicConfig,
  type ConfigStore,
  type McpManager,
  type SessionPanelHandle,
  type SkillManager,
} from "@runfold/agent-runtime";

export const HISTORY_VIEW_TYPE = "runfold.history";

export type ViewKind = "history";
export type WebviewKind = "session" | ViewKind | "settings";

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
  setComputerEnabled(enabled: boolean): Promise<void>;
  prepareComputerDriver(): Promise<void>;
  openComputerPanel(): Promise<void>;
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
 * 侧边栏 Webview 宿主：承载会话历史视图，并为编辑器区设置面板提供
 * 同一套 HTML 渲染与消息路由；具体业务动作通过 `WebviewViewActions` 交给应用层。
 */
export class WebviewViewHost {
  private readonly views = new Map<ViewKind, vscode.WebviewView>();
  private readonly settingsSinks = new Set<(message: ExtensionToWebviewMessage) => void>();

  constructor(private readonly options: WebviewViewHostOptions) {}

  /** 注册设置面板接收广播（配置 / 来源 / 能力 / 语音 / 通知等）；返回解绑函数 */
  registerSettingsSink(sink: (message: ExtensionToWebviewMessage) => void): () => void {
    this.settingsSinks.add(sink);
    return () => {
      this.settingsSinks.delete(sink);
    };
  }

  /** 向侧栏会话视图与设置面板广播配置 / 能力 / 语音 / 通知等消息 */
  postToSettings(message: ExtensionToWebviewMessage): void {
    this.post("history", message);
    for (const sink of this.settingsSinks) {
      sink(message);
    }
  }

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
    runtime: { panel?: SessionPanelHandle },
    message: ExtensionToWebviewMessage,
  ): void {
    void asWebviewPanel(runtime.panel)?.webview.postMessage(message);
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
      csp: {
        "font-src": [webview.cspSource],
        "script-src": ["'wasm-unsafe-eval'", webview.cspSource],
        "frame-src": [webview.cspSource],
      },
      ...(sessionId ? { data: { "session-id": sessionId } } : {}),
    });
  }

  private async onViewMessage(
    kind: ViewKind,
    message: WebviewToExtensionMessage,
  ): Promise<void> {
    await this.dispatchMessage(message, (reply) => this.post(kind, reply));
  }

  /** 供编辑器区设置面板复用同一套消息处理与响应回发 */
  async handlePanelMessage(
    message: WebviewToExtensionMessage,
    post: (message: ExtensionToWebviewMessage) => void,
  ): Promise<void> {
    await this.dispatchMessage(message, post);
  }

  private async dispatchMessage(
    message: WebviewToExtensionMessage,
    post: (message: ExtensionToWebviewMessage) => void,
  ): Promise<void> {
    const { actions, configStore, mcpManager, skillManager } = this.options;
    if (message.type === "init") {
      await actions.ensureInitialized();
      const { config, apiKey, searchApiKey } = await configStore.load();
      const siwc = await actions.getSiwcStatus();
      const sources = await actions.getSources();
      const speech = await actions.getSpeechStatus();
      const instance = await actions.getInstanceInfo();
      post({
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
        post({ type: "https_certificate", certificate });
        break;
      }
      case "get_instance_info": {
        post({ type: "instance_info", instance: await actions.getInstanceInfo() });
        break;
      }
      case "save_instance_config": {
        try {
          await actions.saveInstanceConfig(message.patch);
          post({
            type: "notice",
            level: "info",
            message: "实例配置已保存，请重载窗口后生效",
          });
        } catch (error) {
          post({
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        post({ type: "instance_info", instance: await actions.getInstanceInfo() });
        break;
      }
      case "set_client_token": {
        try {
          await actions.setClientToken(message.token);
          post({
            type: "notice",
            level: "info",
            message: "客户端访问令牌已保存，请重载窗口后生效",
          });
        } catch (error) {
          post({
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        post({ type: "instance_info", instance: await actions.getInstanceInfo() });
        break;
      }
      case "regenerate_server_token": {
        try {
          await actions.regenerateServerToken();
          post({
            type: "notice",
            level: "info",
            message: "服务器访问令牌已重新生成，请重载窗口后使用新令牌",
          });
        } catch (error) {
          post({
            type: "notice",
            level: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        post({ type: "instance_info", instance: await actions.getInstanceInfo() });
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
          post({ type: "instance_info", instance });
          if (instance.sync && !instance.sync.online && instance.sync.error) {
            post({ type: "notice", level: "error", message: instance.sync.error });
          }
        } catch (error) {
          post({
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
          post({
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
      case "set_computer_enabled":
      case "prepare_computer_driver":
      case "open_computer_panel":
      case "set_skill_enabled":
      case "refresh_skills":
      case "read_skill": {
        try {
          switch (message.type) {
            case "save_mcp_config": {
              await mcpManager.saveCustomConfig(message.configJson);
              post({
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
              post({ type: "notice", level: "info", message: "MCP 连接已刷新" });
              break;
            }
            case "set_browser_enabled": {
              await actions.setBrowserEnabled(message.enabled);
              post({
                type: "notice",
                level: "info",
                message: message.enabled
                  ? "浏览器控制已启用，下次对话将提供 browser_* 工具"
                  : "浏览器控制已关闭",
              });
              break;
            }
            case "set_computer_enabled": {
              await actions.setComputerEnabled(message.enabled);
              post({
                type: "notice",
                level: "info",
                message: message.enabled
                  ? "电脑控制已启用，下次对话将提供 computer_* 工具（首次桌面动作需本会话授权）"
                  : "电脑控制已关闭，已停止桌面驱动连接",
              });
              break;
            }
            case "prepare_computer_driver": {
              await actions.prepareComputerDriver();
              post({ type: "notice", level: "info", message: "电脑控制驱动已准备就绪" });
              break;
            }
            case "open_computer_panel": {
              await actions.openComputerPanel();
              break;
            }
            case "set_skill_enabled": {
              await skillManager.setEnabled(message.name, message.enabled);
              break;
            }
            case "refresh_skills": {
              await skillManager.refresh();
              post({ type: "notice", level: "info", message: "技能列表已刷新" });
              break;
            }
            case "read_skill": {
              const result = await skillManager.getContent(message.name);
              post({ type: "skill_content", result });
              break;
            }
          }
        } catch (error) {
          post({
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
