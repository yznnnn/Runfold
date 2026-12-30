import type { SettingsStore } from "../settings/settings-store.ts";

/** 电脑控制能力开关：统一保存在 settings.json 的 computer 域 */
export class ComputerSettingsStore {
  constructor(private readonly settingsStore: SettingsStore) {}

  async loadEnabled(): Promise<boolean> {
    const doc = await this.settingsStore.read();
    return doc.computer.enabled === true;
  }

  async saveEnabled(enabled: boolean): Promise<void> {
    await this.settingsStore.update((draft) => {
      draft.computer = { enabled };
    });
  }
}
