import { atomicWriteJson, readJsonWithRetry } from "../storage";
import type { SkillRecord } from "./discovery";
import { isRecord } from "./frontmatter";

interface SkillsStateFile {
  schemaVersion: number;
  disabled: string[];
  approved: string[];
}

export interface SkillStateStoreOptions {
  stateFilePath: string;
  log: (line: string) => void;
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

/** 技能启用状态持久化：skills.json 中的 disabled / approved 列表 */
export class SkillStateStore {
  private state: SkillsStateFile = { schemaVersion: 1, disabled: [], approved: [] };

  constructor(private readonly options: SkillStateStoreOptions) {}

  async load(): Promise<void> {
    const result = await readJsonWithRetry<Record<string, unknown>>(
      this.options.stateFilePath,
      this.options.log,
    );
    if (result.status === "ok" && isRecord(result.value)) {
      this.state = {
        schemaVersion: 1,
        disabled: Array.isArray(result.value.disabled)
          ? result.value.disabled.filter((item): item is string => typeof item === "string")
          : [],
        approved: Array.isArray(result.value.approved)
          ? result.value.approved.filter((item): item is string => typeof item === "string")
          : [],
      };
    } else {
      this.state = { schemaVersion: 1, disabled: [], approved: [] };
    }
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
    this.state = {
      schemaVersion: 1,
      disabled: [...disabled],
      approved: [...approved],
    };
    await this.persist();
  }

  private stateKey(record: SkillRecord): string {
    return `${record.source}:${record.name}`;
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.options.stateFilePath, this.state);
  }
}
