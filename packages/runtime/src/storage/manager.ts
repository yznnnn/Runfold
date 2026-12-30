import * as path from "node:path";
import type { SpeechStatusInfo } from "@runfold/protocol";
import { normalizeSiwcStoreData, type SiwcCredentialStorage } from "@runfold/llm";
import {
  loadOrCreateInstanceConfig,
  SessionStore,
  type LoadedInstanceConfig,
} from "@runfold/storage";
import { SettingsStore, type SettingsStoreContext } from "../settings/settings-store.ts";
import { ConfigStore } from "../config-store";
import { BrowserSettingsStore } from "../browser/settings";
import { ComputerSettingsStore } from "../computer/settings";
import { InstanceService } from "../services/instance-service";

export interface StorageManagerOptions {
  /** 宿主全局存储根目录（instance.json 与默认 local/client/server 数据目录的根） */
  instanceRoot: string;
  /** 宿主注入的上下文：仅用于旧配置迁移与实例令牌存取 */
  context: SettingsStoreContext;
  log: (line: string) => void;
  adminDir: string;
  workspaceRoot?: string;
  upstreamFetch?: typeof fetch;
  speech: {
    getStatus(): Promise<SpeechStatusInfo>;
    startDownload(): Promise<unknown>;
  };
}

/**
 * 存储与实例管理门面：统一创建并持有 SettingsStore / SessionStore / InstanceService 等持久化组件，
 * 调用方只传目录、凭据上下文与回调，不直接构造或依赖 @runfold/storage。
 */
export class StorageManager {
  readonly settingsStore: SettingsStore;
  readonly configStore: ConfigStore;
  readonly sessionStore: SessionStore;
  readonly instanceService: InstanceService;
  readonly browserSettings: BrowserSettingsStore;
  readonly computerSettings: ComputerSettingsStore;
  readonly siwcCredentialStore: SiwcCredentialStorage;
  readonly dataDir: string;
  readonly userSkillsDir: string;
  private readonly instance: LoadedInstanceConfig;

  constructor(options: StorageManagerOptions) {
    this.instance = loadOrCreateInstanceConfig(options.instanceRoot, options.log);
    this.dataDir = this.instance.dataDir;
    this.userSkillsDir = path.join(this.dataDir, "skills");
    options.log(
      `[storage] 当前模式 ${this.instance.config.mode}，数据目录 ${this.dataDir}，机器标识 ${this.instance.config.machineKey}`,
    );

    this.settingsStore = new SettingsStore(options.context, options.log, this.dataDir, {
      readOnly: this.instance.config.mode === "client",
    });
    this.configStore = new ConfigStore(this.settingsStore);
    this.browserSettings = new BrowserSettingsStore(this.settingsStore);
    this.computerSettings = new ComputerSettingsStore(this.settingsStore);
    this.siwcCredentialStore = {
      read: async () => {
        const doc = await this.settingsStore.read();
        return normalizeSiwcStoreData(doc.secrets.siwc);
      },
      write: async (data) => {
        await this.settingsStore.update((draft) => {
          draft.secrets.siwc = data;
        });
      },
    };

    this.instanceService = new InstanceService({
      context: { secrets: options.context.secrets },
      log: options.log,
      adminDir: options.adminDir,
      instanceRoot: options.instanceRoot,
      instance: this.instance,
      settingsStore: this.settingsStore,
      skillsDir: this.userSkillsDir,
      ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(options.upstreamFetch ? { upstreamFetch: options.upstreamFetch } : {}),
      speech: options.speech,
    });
    this.sessionStore = new SessionStore(
      this.dataDir,
      this.instance.config.machineKey,
      options.workspaceRoot,
      options.log,
      this.instanceService.createSessionTransport(),
    );
  }

  dispose(): Promise<void> {
    return this.instanceService.dispose();
  }
}
