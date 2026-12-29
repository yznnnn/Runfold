import * as path from "node:path";
import * as vscode from "vscode";
import type { ComputerPanelCommand } from "@runfold/protocol";
import type { SettingsStore } from "@runfold/storage";
import {
  ComputerDriverManager,
  ComputerSettingsStore,
  CUA_DRIVER_VERSION,
} from "@runfold/agent-runtime";
import { ComputerPanelManager } from "./panel.ts";

export interface ComputerBridgeOptions {
  settingsStore: SettingsStore;
  globalStorageDir: string;
  extensionPath: string;
  fetchImpl?: typeof fetch;
  log: (line: string) => void;
  onEnabledChanged: () => Promise<void>;
  onStatusChange: () => void;
  onNotice?: (level: "info" | "warn", message: string) => void;
}

/** 电脑控制桥：管理配置开关、驱动生命周期与「电脑桌面」投影面板（人工接管输入） */
export class ComputerBridge {
  readonly computerManager: ComputerDriverManager;
  private readonly computerSettings: ComputerSettingsStore;
  private readonly panelManager: ComputerPanelManager;
  private computerEnabled = false;
  private readonly unsubscribeStatus: () => void;
  private readonly unsubscribePanelEvents: () => void;

  constructor(private readonly options: ComputerBridgeOptions) {
    this.computerSettings = new ComputerSettingsStore(options.settingsStore);
    this.computerManager = new ComputerDriverManager({
      globalStorageDir: options.globalStorageDir,
      bundledZipDir: path.join(
        options.extensionPath,
        "dist",
        "vendor",
        "cua-driver",
        CUA_DRIVER_VERSION,
      ),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      log: options.log,
    });
    this.panelManager = new ComputerPanelManager({
      extensionUri: vscode.Uri.file(options.extensionPath),
      log: options.log,
      onResize: (width, height, dpr) => {
        this.computerManager.setProjectionViewport(width, height, dpr);
      },
      onVisibilityChange: (visible) => {
        void this.computerManager.setStreamingActive(visible);
      },
      onCommand: (command) => this.handlePanelCommand(command),
      onPanelClosed: () => {
        void this.computerManager.closeProjection();
      },
    });
    this.unsubscribeStatus = this.computerManager.onDidChange(() => {
      options.onStatusChange();
    });
    this.unsubscribePanelEvents = this.computerManager.onComputerPanelEvent((event) => {
      this.panelManager.postEvent(event);
    });
  }

  async init(): Promise<void> {
    const enabled = await this.computerSettings.loadEnabled();
    this.computerEnabled = enabled;
    this.computerManager.setEnabled(enabled);
    if (enabled) {
      this.warmupDriver();
    }
  }

  async reload(): Promise<void> {
    const enabled = await this.computerSettings.loadEnabled();
    if (enabled !== this.computerEnabled) {
      this.computerEnabled = enabled;
      this.computerManager.setEnabled(enabled);
      if (enabled) {
        this.warmupDriver();
      }
      await this.options.onEnabledChanged();
    }
  }

  isEnabled(): boolean {
    return this.computerEnabled;
  }

  async setComputerEnabled(enabled: boolean): Promise<void> {
    if (this.computerEnabled === enabled) {
      return;
    }
    await this.computerSettings.saveEnabled(enabled);
    this.computerEnabled = enabled;
    this.computerManager.setEnabled(enabled);
    this.options.log(`[computer] 电脑控制已${enabled ? "启用" : "关闭"}`);
    if (enabled) {
      this.warmupDriver();
    }
    await this.options.onEnabledChanged();
  }

  async prepareDriver(): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("当前版本仅支持 Windows 桌面控制");
    }
    await this.computerManager.prepareDriver();
  }

  /** 用户主动打开「电脑桌面」投影标签页（模型工具调用与开启能力均不会自动打开） */
  openComputerPanel(): void {
    if (!this.computerEnabled) {
      this.options.onNotice?.("warn", "请先在“能力管理”中启用电脑控制，再打开桌面投影。");
      return;
    }
    this.panelManager.show(vscode.ViewColumn.Beside);
  }

  reviveComputerPanel(panel: vscode.WebviewPanel): void {
    this.panelManager.revive(panel);
  }

  private handlePanelCommand(command: ComputerPanelCommand): void {
    switch (command.type) {
      case "takeover":
        this.computerManager.setTakeover(command.enabled);
        break;
      case "stop":
        this.computerManager.stopComputerControl();
        this.options.onNotice?.("info", "已停止电脑控制并撤销所有会话的电脑授权。");
        break;
      case "mouse":
      case "wheel":
      case "key":
      case "text":
        void this.computerManager.handleUserInput(command);
        break;
      default:
        break;
    }
  }

  private warmupDriver(): void {
    if (process.platform !== "win32") {
      return;
    }
    void this.computerManager.prepareDriver().catch((error) => {
      this.options.log(
        `[computer] 后台准备驱动失败（可在设置页点击「准备 / 修复驱动」重试）：${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  dispose(): void {
    this.unsubscribeStatus();
    this.unsubscribePanelEvents();
    this.panelManager.dispose();
    void this.computerManager.dispose();
  }
}
