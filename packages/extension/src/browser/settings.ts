import * as path from "node:path";
import { atomicWriteJson, readJsonWithRetry } from "../storage";

const SCHEMA_VERSION = 1;

/** 浏览器能力开关，保存在 <globalStorage>/browser.json，与 Agent 模型配置解耦 */
export class BrowserSettingsStore {
  readonly filePath: string;

  constructor(
    dataDir: string,
    private readonly log: (line: string) => void,
  ) {
    this.filePath = path.join(dataDir, "browser.json");
  }

  async loadEnabled(): Promise<boolean> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.filePath, this.log);
    if (result.status === "ok" && result.value && typeof result.value === "object") {
      return result.value.enabled === true;
    }
    return false;
  }

  async saveEnabled(enabled: boolean): Promise<void> {
    await atomicWriteJson(this.filePath, { schemaVersion: SCHEMA_VERSION, enabled });
  }
}
