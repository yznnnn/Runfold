import type { LogSink } from "../runtime-types";
import {
  buildDefaultSystemPrompt,
  type AgentConfig,
  type Capability,
} from "@runfold/agent-core";
import type { AvailableSkillInfo, CapabilitiesSnapshot } from "@runfold/protocol";
import type { BrowserManager } from "../browser/manager";
import type { ComputerDriverManager } from "../computer/driver-manager.ts";
import type { ConfigStore } from "../config-store";
import type { McpManager } from "../mcp/manager";
import type { OfficeToolManager } from "../tools/office/tools";
import type { SkillManager } from "../skills/manager";
import { assembleCapabilities, type CapabilityResolutionContext } from "../tools/index";
import { buildToolInventory } from "../tools/inventory";

export interface BrowserCapabilityBridge {
  readonly browserManager: BrowserManager;
  isEnabled(): boolean;
  ensureBrowserPanel(sessionId: string): Promise<void>;
}

export interface ComputerCapabilityBridge {
  readonly computerManager: ComputerDriverManager;
  isEnabled(): boolean;
}

export interface CapabilityServiceOptions {
  environmentText: string;
  configStore: ConfigStore;
  browserBridge: BrowserCapabilityBridge;
  computerBridge?: ComputerCapabilityBridge;
  officeManager: OfficeToolManager;
  skillManager: SkillManager;
  mcpManager: McpManager;
  output: LogSink;
  hasHistoryView(): boolean;
  postSnapshot(snapshot: CapabilitiesSnapshot): void;
  refreshRuntimes(): Promise<void>;
  postAvailableSkills(skills: AvailableSkillInfo[]): void;
}

/**
 * 能力装配与快照服务：负责能力解析上下文、系统提示词构建、
 * 工具清单快照推送以及能力变化后对运行中会话的统一刷新。
 */
export class CapabilityService {
  private snapshotSeq = 0;

  constructor(private readonly options: CapabilityServiceOptions) {}

  /** 构建统一能力解析上下文：运行时装配与工具清单共用，保证判断规则只有一份 */
  createContext(
    config: AgentConfig,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): CapabilityResolutionContext {
    return {
      config,
      searchApiKey,
      sessionId,
      browserEnabled: this.options.browserBridge.isEnabled(),
      computerEnabled: this.options.computerBridge?.isEnabled() ?? false,
      ...(this.options.computerBridge
        ? { computerManager: this.options.computerBridge.computerManager }
        : {}),
      browserManager: this.options.browserBridge.browserManager,
      ensureBrowserPanel: (id) => this.options.browserBridge.ensureBrowserPanel(id),
      officeManager: this.options.officeManager,
      skillManager: this.options.skillManager,
      mcpManager: this.options.mcpManager,
      log: (line) => {
        this.options.output.appendLine(line);
      },
    };
  }

  /** 装配当前配置下启用的能力：按能力组顺序收集工具与提示词片段 */
  buildCapabilities(
    config: AgentConfig,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[] {
    return assembleCapabilities(this.createContext(config, searchApiKey, sessionId));
  }

  buildSystemPrompt(config: AgentConfig, searchApiKey?: string): string {
    return this.buildSystemPromptFromCapabilities(
      this.buildCapabilities(config, searchApiKey),
    );
  }

  buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string {
    return buildDefaultSystemPrompt({
      environment: this.options.environmentText,
      toolLines: capabilities.flatMap((capability) => capability.prompt?.toolLines ?? []),
      rules: capabilities.flatMap((capability) => capability.prompt?.rules ?? []),
      sections: capabilities.flatMap((capability) => capability.prompt?.sections ?? []),
    });
  }

  /** 能力或配置变化：先刷新各会话工具与提示词，再广播最新清单 */
  async notifyChanged(): Promise<void> {
    await this.options.refreshRuntimes();
    this.broadcast();
  }

  broadcast(): void {
    void this.postSnapshot();
  }

  broadcastAvailableSkills(): void {
    this.options.postAvailableSkills(this.options.skillManager.getPromptSkills());
  }

  private async postSnapshot(): Promise<void> {
    if (!this.options.hasHistoryView()) {
      return;
    }
    const seq = ++this.snapshotSeq;
    const { config, searchApiKey } = await this.options.configStore.load();
    if (seq !== this.snapshotSeq || !this.options.hasHistoryView()) {
      return;
    }
    const browserRuntime = this.options.browserBridge.browserManager.describe();
    const browserEnabled = this.options.browserBridge.isEnabled();
    const computerBridge = this.options.computerBridge;
    const computerStatus = computerBridge?.computerManager.getStatus();
    this.options.postSnapshot({
      mcpServers: this.options.mcpManager.getSnapshot(),
      mcpConfigJson: this.options.mcpManager.getCustomConfigJson(),
      skills: this.options.skillManager.getSnapshot(),
      skillDirs: this.options.skillManager.getDirectories(),
      browser: {
        enabled: browserEnabled,
        available: browserRuntime.available,
        ...(browserRuntime.browserName ? { browserName: browserRuntime.browserName } : {}),
        ...(browserRuntime.executablePath
          ? { executablePath: browserRuntime.executablePath }
          : {}),
        activeSessions: browserRuntime.activeSessions,
        ...(browserRuntime.error ? { error: browserRuntime.error } : {}),
      },
      ...(computerBridge && computerStatus
        ? {
            computer: {
              enabled: computerBridge.isEnabled(),
              platformSupported: computerStatus.platformSupported,
              driverInstalled: computerStatus.driverInstalled,
              driverRunning: computerStatus.driverRunning,
              driverVersion: computerStatus.driverVersion,
              ...(computerStatus.preparing ? { preparing: true } : {}),
              ...(computerStatus.progressText
                ? { progressText: computerStatus.progressText }
                : {}),
              ...(computerStatus.error ? { error: computerStatus.error } : {}),
            },
          }
        : {}),
      tools: buildToolInventory({
        ...this.createContext(config, searchApiKey),
        browserAvailable: browserRuntime.available,
        ...(browserRuntime.error ? { browserError: browserRuntime.error } : {}),
      }),
    });
  }
}
