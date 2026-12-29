import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { BrowserManager } from "@runfold/agent-runtime/browser/manager";
import { BrowserPanelManager } from "./panel";
import type { BrowserPanelCommand } from "@runfold/protocol";
import type { SettingsStore } from "@runfold/storage";
import { BrowserSettingsStore } from "@runfold/agent-runtime/browser/settings";
import { asWebviewPanel } from "../session/panel-adapter.ts";
import type { SessionPanelHandle } from "@runfold/agent-runtime";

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

export interface BrowserBridgeOptions {
  extensionUri: vscode.Uri;
  settingsStore: SettingsStore;
  log: (line: string) => void;
  resolveBesideColumn(sessionColumn?: vscode.ViewColumn): vscode.ViewColumn;
  getSessionRuntime(sessionId: string): { panel?: SessionPanelHandle } | undefined;
  /** 浏览器开关变化后刷新会话能力并广播，由组合根注入 */
  onEnabledChanged(): Promise<void> | void;
}

/**
 * 浏览器子系统门面：持有 BrowserManager / BrowserPanelManager / 开关设置，
 * 负责投影面板命令路由、手动浏览与开关切换，不直接感知会话消息协议。
 */
export class BrowserBridge {
  readonly browserManager: BrowserManager;
  readonly browserPanelManager: BrowserPanelManager;
  private readonly browserSettings: BrowserSettingsStore;
  private browserEnabled = false;

  constructor(private readonly options: BrowserBridgeOptions) {
    this.browserSettings = new BrowserSettingsStore(options.settingsStore);
    this.browserManager = new BrowserManager({
      log: options.log,
      onEvent: (sessionId, event) => {
        this.browserPanelManager.handleEvent(sessionId, event);
      },
    });
    this.browserPanelManager = new BrowserPanelManager({
      extensionUri: options.extensionUri,
      log: options.log,
      onUserClose: (sessionId) => {
        void this.handleBrowserPanelClosedByUser(sessionId);
      },
      onVisibilityChange: (sessionId, visible) => {
        this.browserManager.setStreamingActive(sessionId, visible);
      },
      onResize: (sessionId, width, height, dpr) => {
        this.browserManager.setViewport(sessionId, width, height, dpr);
      },
      onCommand: (sessionId, command) => {
        void this.handleBrowserPanelCommand(sessionId, command);
      },
    });
  }

  async init(): Promise<void> {
    this.browserEnabled = await this.browserSettings.loadEnabled();
  }

  /** 客户端模式刷新配置后重新加载浏览器开关 */
  async reload(): Promise<void> {
    this.browserEnabled = await this.browserSettings.loadEnabled();
  }

  isEnabled(): boolean {
    return this.browserEnabled;
  }

  dispose(): void {
    this.browserPanelManager.dispose();
    void this.browserManager.dispose();
  }

  async ensureBrowserPanel(sessionId: string): Promise<void> {
    const runtime = this.options.getSessionRuntime(sessionId);
    this.browserPanelManager.show(
      sessionId,
      this.options.resolveBesideColumn(asWebviewPanel(runtime?.panel)?.viewColumn),
    );
  }

  async closeBrowserSession(sessionId: string): Promise<void> {
    await this.browserManager.closeSession(sessionId, "closed");
    this.browserPanelManager.closePanel(sessionId);
  }

  reviveBrowserPanel(panel: vscode.WebviewPanel, sessionId: string): void {
    this.browserPanelManager.revive(panel, sessionId);
  }

  /** 打开一个不依赖 Agent 会话的独立手动浏览器标签页 */
  async openManualBrowser(): Promise<void> {
    if (!this.browserEnabled) {
      void vscode.window.showWarningMessage("请先在“能力管理”中启用浏览器控制，再打开浏览器。");
      return;
    }
    const sessionId = `manual-${crypto.randomBytes(6).toString("hex")}`;
    this.options.log(`[browser] 打开手动浏览器 ${sessionId}`);
    this.browserPanelManager.show(sessionId, vscode.ViewColumn.Active);
  }

  async setBrowserEnabled(enabled: boolean): Promise<void> {
    if (this.browserEnabled === enabled) {
      return;
    }
    this.browserEnabled = enabled;
    await this.browserSettings.saveEnabled(enabled);
    this.options.log(`[browser] 浏览器控制已${enabled ? "启用" : "关闭"}`);
    if (!enabled) {
      await this.browserManager.closeAll("closed");
      this.browserPanelManager.closeAllPanels();
    }
    await this.options.onEnabledChanged();
  }

  private async handleBrowserPanelClosedByUser(sessionId: string): Promise<void> {
    await this.browserManager.closeSession(sessionId, "closed");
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
    this.options.log(`[browser] 手动浏览操作失败 session=${sessionId}：${message}`);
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
}
