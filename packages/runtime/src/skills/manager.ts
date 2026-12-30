import * as path from "node:path";
import type { Capability, ToolDefinition } from "@runfold/core";
import type { SkillContentResult, SkillInfo, SkillSource } from "@runfold/protocol";
import type { SettingsStore } from "../settings/settings-store.ts";
import { discoverSkills, type SkillDirectory, type SkillRecord } from "./discovery";
import { currentPlatformName, SkillStateStore } from "./state";
import {
  buildSkillToolDefinition,
  buildSkillsCapability,
  readSkillContent,
  readSkillText,
} from "./tool";

export { parseFrontmatter } from "./frontmatter";

export interface SkillPromptInfo {
  name: string;
  description: string;
}

export interface SkillManagerOptions {
  builtinDir: string;
  userDir: string;
  projectRoots: string[];
  settingsStore: SettingsStore;
  log: (line: string) => void;
  platform?: string;
}

/**
 * 技能管理器门面：维护技能记录与变更通知，
 * 发现/解析委托 discovery 与 frontmatter，启用状态委托 SkillStateStore，
 * 工具/能力装配与正文读取委托 tool。
 */
export class SkillManager {
  private readonly log: (line: string) => void;
  private readonly platform: string;
  private readonly projectSkillDirs: string[];
  private readonly stateStore: SkillStateStore;
  private records = new Map<string, SkillRecord>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: SkillManagerOptions) {
    this.log = options.log;
    this.platform = options.platform ?? currentPlatformName();
    this.projectSkillDirs = options.projectRoots.flatMap((root) => [
      path.join(root, ".claude", "skills"),
      path.join(root, ".agents", "skills"),
      path.join(root, ".github", "skills"),
    ]);
    this.stateStore = new SkillStateStore({
      settingsStore: options.settingsStore,
    });
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.log(
          `[skills] 变更监听器异常：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async init(): Promise<void> {
    await this.stateStore.load();
    await this.scan();
  }

  async refresh(): Promise<void> {
    await this.stateStore.load();
    await this.scan();
    this.notify();
  }

  private async scan(): Promise<void> {
    const dirs: SkillDirectory[] = [
      { source: "builtin", dir: this.options.builtinDir },
      { source: "user", dir: this.options.userDir },
      ...this.projectSkillDirs.map((dir) => ({ source: "project" as const, dir })),
    ];
    this.records = await discoverSkills(dirs, this.log);
  }

  private isPlatformSupported(record: SkillRecord): boolean {
    return record.platforms.length === 0 || record.platforms.includes(this.platform);
  }

  private isEnabled(record: SkillRecord): boolean {
    if (record.error || !this.isPlatformSupported(record)) {
      return false;
    }
    return this.stateStore.isEnabled(record);
  }

  private getUsableRecords(): SkillRecord[] {
    return [...this.records.values()].filter(
      (record) => !record.error && this.isPlatformSupported(record) && this.isEnabled(record),
    );
  }

  getSnapshot(): SkillInfo[] {
    const sourceOrder: Record<SkillSource, number> = { builtin: 0, user: 1, project: 2 };
    return [...this.records.values()]
      .map((record): SkillInfo => ({
        name: record.name,
        description: record.description,
        source: record.source,
        enabled: this.isEnabled(record),
        platformSupported: this.isPlatformSupported(record),
        platforms: record.platforms,
        ...(record.promptHook ? { promptHook: record.promptHook } : {}),
        files: record.files,
        ...(record.error ? { error: record.error } : {}),
      }))
      .sort(
        (a, b) =>
          sourceOrder[a.source] - sourceOrder[b.source] || a.name.localeCompare(b.name),
      );
  }

  getPromptSkills(): SkillPromptInfo[] {
    return this.getUsableRecords().map((record) => ({
      name: record.name,
      description: record.description,
    }));
  }

  getPromptHooks(): string[] {
    return this.getUsableRecords()
      .map((record) => record.promptHook)
      .filter((hook): hook is string => typeof hook === "string" && hook.trim().length > 0);
  }

  getDirectories(): string[] {
    return [this.options.builtinDir, this.options.userDir, ...this.projectSkillDirs];
  }

  /** 技能能力：存在可用技能时提供 load_skill 工具与对应的提示词片段 */
  getCapability(): Capability | null {
    return buildSkillsCapability(this.getUsableRecords(), (name, file) =>
      this.loadForAgent(name, file),
    );
  }

  getToolDefinition(): ToolDefinition | null {
    return buildSkillToolDefinition(this.getUsableRecords(), (name, file) =>
      this.loadForAgent(name, file),
    );
  }

  async loadForAgent(name: string, file?: string): Promise<string> {
    const record = [...this.records.values()].find(
      (item) =>
        item.name === name &&
        !item.error &&
        this.isPlatformSupported(item) &&
        this.isEnabled(item),
    );
    if (!record) {
      const available = this.getUsableRecords()
        .map((item) => item.name)
        .join("、");
      throw new Error(
        `技能不可用：${name}${available ? `（可用：${available}）` : "（当前没有已启用的可用技能）"}`,
      );
    }
    return readSkillText(record, file);
  }

  /** 管理界面查看技能内容（不要求启用，但要求解析成功） */
  async getContent(name: string): Promise<SkillContentResult> {
    const record = [...this.records.values()].find((item) => item.name === name && !item.error);
    if (!record) {
      throw new Error(`未找到技能：${name}`);
    }
    return readSkillContent(record);
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const record = [...this.records.values()].find((item) => item.name === name && !item.error);
    if (!record) {
      throw new Error(`未找到技能：${name}`);
    }
    if (!this.isPlatformSupported(record)) {
      throw new Error(`技能 ${name} 不适用于当前平台（${this.platform}）`);
    }
    await this.stateStore.setEnabled(record, enabled);
    this.notify();
  }
}
