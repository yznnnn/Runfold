import type { SettingsStore } from "../settings/settings-store.ts";

/** 浏览器能力开关：统一保存在 settings.json 的 browser 域 */
export class BrowserSettingsStore {
  constructor(private readonly settingsStore: SettingsStore) {}

  async loadEnabled(): Promise<boolean> {
    const doc = await this.settingsStore.read();
    return doc.browser.enabled === true;
  }

  async saveEnabled(enabled: boolean): Promise<void> {
    await this.settingsStore.update((draft) => {
      draft.browser = { enabled };
    });
  }
}
