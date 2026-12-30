import type { SettingsStore } from "../settings/settings-store.ts";
import type { SkillRecord } from "./discovery";

interface SkillsState {
  disabled: string[];
  approved: string[];
}

export interface SkillStateStoreOptions {
  settingsStore: SettingsStore;
}

export function currentPlatformName(): string {
  if (process.platform === "win32") {
    return "windows";
  }
  if (process.platform === "darwin") {
    return "macos";
  }
  return "linux";
}

/** 技能启用状态：统一持久化在 settings.json 的 skills 域（disabled / approved 列表） */
export class SkillStateStore {
  private state: SkillsState = { disabled: [], approved: [] };

  constructor(private readonly options: SkillStateStoreOptions) {}

  async load(): Promise<void> {
    const doc = await this.options.settingsStore.read();
    this.state = {
      disabled: [...doc.skills.disabled],
      approved: [...doc.skills.approved],
    };
  }

  isEnabled(record: SkillRecord): boolean {
    const key = this.stateKey(record);
    if (this.state.disabled.includes(key)) {
      return false;
    }
    if (record.source === "project") {
      return this.state.approved.includes(key);
    }
    return true;
  }

  async setEnabled(record: SkillRecord, enabled: boolean): Promise<void> {
    const key = this.stateKey(record);
    const disabled = new Set(this.state.disabled);
    const approved = new Set(this.state.approved);
    if (enabled) {
      disabled.delete(key);
      if (record.source === "project") {
        approved.add(key);
      } else {
        approved.delete(key);
      }
    } else {
      disabled.add(key);
      approved.delete(key);
    }
    const next: SkillsState = { disabled: [...disabled], approved: [...approved] };
    await this.options.settingsStore.update((draft) => {
      draft.skills = { disabled: [...next.disabled], approved: [...next.approved] };
    });
    this.state = next;
  }

  private stateKey(record: SkillRecord): string {
    return `${record.source}:${record.name}`;
  }
}
