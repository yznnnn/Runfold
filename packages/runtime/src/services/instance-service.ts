import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SecretStorageLike } from "../runtime-types";
import type { InstanceConfigPatch, InstanceInfo, InstanceMode, SpeechStatusInfo } from "@runfold/protocol";
import {
  applyInstancePatch,
  atomicWriteFile,
  CLIENT_TOKEN_SECRET_KEY,
  createRemoteSessionTransport,
  resolveActiveDataDir,
  RunfoldApiClient,
  RunfoldHttpServer,
  saveInstanceConfig,
  SERVER_TOKEN_SECRET_KEY,
  SyncService,
  validateInstanceConfig,
  workspaceKey,
  type InstanceConfig,
  type LoadedInstanceConfig,
  type RemoteSessionTransport,
  type ServerSpeechBridge,
  type ServerSpeechStatus,
} from "@runfold/storage";
import type { SettingsStore } from "../settings/settings-store.ts";

export interface InstanceServiceOptions {
  context: { secrets: SecretStorageLike };
  log: (line: string) => void;
  adminDir: string;
  instanceRoot: string;
  instance: LoadedInstanceConfig;
  settingsStore: SettingsStore;
  skillsDir: string;
  workspaceRoot?: string;
  upstreamFetch?: typeof fetch;
  speech: {
    getStatus(): Promise<SpeechStatusInfo>;
    startDownload(): Promise<unknown>;
  };
}

function ensureWritableDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.runfold-write-${crypto.randomBytes(4).toString("hex")}`);
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
  } catch (error) {
    throw new Error(
      `数据目录不可写：${dir}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
}

function toServerSpeechStatus(status: SpeechStatusInfo): ServerSpeechStatus {
  return {
    installed: status.modelInstalled,
    ready: status.ready,
    downloading: Boolean(status.download),
    ...(status.download
      ? { receivedBytes: status.download.receivedBytes, totalBytes: status.download.totalBytes }
      : {}),
    ...(status.error ? { error: status.error } : {}),
  };
}

/**
 * 实例与运行模式服务：负责 instance.json 校验保存、访问令牌（SecretStorage）、
 * 服务器模式 HTTP 服务生命周期、客户端模式同步连接与刷新触发。
 */
export class InstanceService {
  private readonly instance: LoadedInstanceConfig;
  private readonly apiClient?: RunfoldApiClient;
  private readonly syncService?: SyncService;
  private httpServer?: RunfoldHttpServer;
  private serverError?: string;
  private serverToken?: string;
  private clientHasToken = false;
  private onClientRefreshed?: () => Promise<void>;

  constructor(private readonly options: InstanceServiceOptions) {
    this.instance = options.instance;
    if (options.instance.config.mode === "client") {
      const apiClient = new RunfoldApiClient({
        baseUrl: options.instance.config.client.serverUrl,
        token: "",
        log: options.log,
      });
      this.apiClient = apiClient;
      this.syncService = new SyncService({
        client: apiClient,
        settingsSink: options.settingsStore,
        skillsDir: options.skillsDir,
        machine: {
          machineKey: options.instance.config.machineKey,
          name: options.instance.config.machineName,
          platform: process.platform,
        },
        log: options.log,
        ...(options.upstreamFetch ? { upstreamFetch: options.upstreamFetch } : {}),
      });
    }
  }

  get mode(): InstanceMode {
    return this.instance.config.mode;
  }

  isLocalMode(): boolean {
    return this.instance.config.mode === "local";
  }

  setOnClientRefreshed(handler: () => Promise<void>): void {
    this.onClientRefreshed = handler;
  }

  /** 客户端模式返回远端会话传输桥；本地 / 服务器模式返回 undefined 使用本地直写 */
  createSessionTransport(): RemoteSessionTransport | undefined {
    const apiClient = this.apiClient;
    const syncService = this.syncService;
    if (!apiClient || !syncService) {
      return undefined;
    }
    return createRemoteSessionTransport({
      client: apiClient,
      machineKey: this.instance.config.machineKey,
      workspaceKey: workspaceKey(this.options.workspaceRoot),
      isOnline: () => syncService.isOnline(),
    });
  }

  resolveSpeechDownloadFetch(): Promise<typeof fetch | null> {
    return this.syncService ? this.syncService.createSpeechModelFetch() : Promise.resolve(null);
  }

  /** 按模式初始化运行期能力：服务器模式启动 HTTP 服务，客户端模式读取令牌并首次同步 */
  async initialize(): Promise<void> {
    const config = this.instance.config;
    if (config.mode === "server") {
      await this.startServerMode(config);
      return;
    }
    if (config.mode === "client") {
      await this.startClientMode(config);
    }
  }

  async dispose(): Promise<void> {
    const server = this.httpServer;
    this.httpServer = undefined;
    if (server) {
      await server.close().catch(() => undefined);
    }
  }

  getInstanceInfo(): Promise<InstanceInfo> {
    const config = this.instance.config;
    const info: InstanceInfo = {
      filePath: this.instance.filePath,
      machineKey: config.machineKey,
      machineName: config.machineName,
      mode: config.mode,
      dataDir: this.instance.dataDir,
      warnings: this.instance.warnings,
      local: { dataDir: config.local.dataDir },
      client: {
        serverUrl: config.client.serverUrl,
        dataDir: config.client.dataDir,
        hasToken: this.clientHasToken,
      },
      server: {
        dataDir: config.server.dataDir,
        host: config.server.host,
        port: config.server.port,
        running: Boolean(this.httpServer?.address),
        ...(this.serverError ? { error: this.serverError } : {}),
        ...(config.mode === "server" && this.serverToken ? { token: this.serverToken } : {}),
      },
      ...(this.syncService ? { sync: this.syncService.getStatus() } : {}),
    };
    return Promise.resolve(info);
  }

  async saveInstanceConfig(patch: InstanceConfigPatch): Promise<void> {
    const raw = patch ?? {};
    if (raw.mode !== undefined && raw.mode !== "local" && raw.mode !== "client" && raw.mode !== "server") {
      throw new Error("非法的运行模式");
    }
    if (raw.machineName !== undefined) {
      const name = raw.machineName.trim();
      if (!name || name.length > 64) {
        throw new Error("机器名称不能为空且不超过 64 个字符");
      }
    }
    const validateDir = (label: string, value: string | null | undefined): void => {
      if (value === undefined || value === null) {
        return;
      }
      const text = value.trim();
      if (text && !path.isAbsolute(text)) {
        throw new Error(`${label}必须为绝对路径`);
      }
    };
    validateDir("本地数据目录", raw.local?.dataDir);
    validateDir("客户端缓存目录", raw.client?.dataDir);
    validateDir("服务器数据目录", raw.server?.dataDir);
    if (raw.server?.port !== undefined) {
      const port = raw.server.port;
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error("服务器端口必须在 1024–65535 之间");
      }
    }
    const next = applyInstancePatch(this.instance.config, raw);
    const errors = validateInstanceConfig(next);
    if (errors.length > 0) {
      throw new Error(errors.join("；"));
    }
    const localDir = next.local.dataDir ?? path.join(this.options.instanceRoot, "local");
    const clientDir = next.client.dataDir ?? path.join(this.options.instanceRoot, "client");
    const serverDir = next.server.dataDir ?? localDir;
    for (const dir of new Set([localDir, clientDir, serverDir])) {
      ensureWritableDir(dir);
    }
    saveInstanceConfig(this.instance.filePath, next);
    this.instance.config = next;
    this.options.log(
      `[storage] 已保存实例配置：模式 ${next.mode}，生效数据目录 ${resolveActiveDataDir(next, this.options.instanceRoot)}`,
    );
  }

  async setClientToken(token: string): Promise<void> {
    const trimmed = token.trim();
    if (!trimmed) {
      throw new Error("请输入客户端访问令牌");
    }
    await this.options.context.secrets.store(CLIENT_TOKEN_SECRET_KEY, trimmed);
    this.clientHasToken = true;
  }

  async regenerateServerToken(): Promise<void> {
    const token = crypto.randomBytes(32).toString("base64url");
    await this.options.context.secrets.store(SERVER_TOKEN_SECRET_KEY, token);
    this.serverToken = token;
    this.options.log("[server] 已重新生成服务器访问令牌（重载窗口后生效）");
  }

  /** 手动刷新客户端同步；同步结束后通知上层重新加载各 store 与界面 */
  async refreshClientSync(): Promise<void> {
    const sync = this.syncService;
    const client = this.apiClient;
    if (!sync || !client) {
      return;
    }
    const config = this.instance.config;
    if (!config.client.serverUrl) {
      sync.markNotConfigured("客户端模式尚未配置服务器地址，请在运行模式设置中填写");
      return;
    }
    const token = await this.options.context.secrets.get(CLIENT_TOKEN_SECRET_KEY);
    this.clientHasToken = Boolean(token);
    if (!token) {
      sync.markNotConfigured("客户端模式尚未配置访问令牌，请在运行模式设置中填写");
      return;
    }
    client.setToken(token);
    await sync.refresh("手动刷新");
    await this.onClientRefreshed?.();
  }

  private async startServerMode(config: InstanceConfig): Promise<void> {
    const { log, context } = this.options;
    let token = await context.secrets.get(SERVER_TOKEN_SECRET_KEY);
    if (!token) {
      token = crypto.randomBytes(32).toString("base64url");
      await context.secrets.store(SERVER_TOKEN_SECRET_KEY, token);
      log("[server] 已生成服务器访问令牌并写入 SecretStorage");
    }
    this.serverToken = token;
    try {
      // 确保服务器数据目录内存在统一结构的 settings.json
      await this.options.settingsStore.read();
    } catch (error) {
      log(`[server] 读取共享配置失败：${error instanceof Error ? error.message : String(error)}`);
    }
    await this.writeOwnMachineMeta(config);
    const speech: ServerSpeechBridge = {
      getStatus: async () => toServerSpeechStatus(await this.options.speech.getStatus()),
      startDownload: async () => {
        await this.options.speech.startDownload();
        return toServerSpeechStatus(await this.options.speech.getStatus());
      },
    };
    const server = new RunfoldHttpServer({
      host: config.server.host,
      port: config.server.port,
      dataDir: this.options.settingsStore.dataDir,
      token,
      adminDir: this.options.adminDir,
      log,
      speech,
    });
    try {
      const address = await server.start();
      this.httpServer = server;
      this.serverError = undefined;
      log(`[server] HTTP 服务已启动：http://${address.host}:${address.port}（管理页 /admin）`);
    } catch (error) {
      this.serverError = `服务未启动：${error instanceof Error ? error.message : String(error)}`;
      log(`[server] ${this.serverError}`);
    }
  }

  private async startClientMode(config: InstanceConfig): Promise<void> {
    const sync = this.syncService;
    const client = this.apiClient;
    if (!sync || !client) {
      return;
    }
    const token = await this.options.context.secrets.get(CLIENT_TOKEN_SECRET_KEY);
    this.clientHasToken = Boolean(token);
    if (!config.client.serverUrl) {
      sync.markNotConfigured("客户端模式尚未配置服务器地址，请在运行模式设置中填写");
      this.options.log("[sync] 客户端模式尚未配置服务器地址");
      return;
    }
    if (!token) {
      sync.markNotConfigured("客户端模式尚未配置访问令牌，请在运行模式设置中填写");
      this.options.log("[sync] 客户端模式尚未配置访问令牌");
      return;
    }
    client.setToken(token);
    await sync.refresh("启动");
  }

  private async writeOwnMachineMeta(config: InstanceConfig): Promise<void> {
    try {
      const meta = {
        machineKey: config.machineKey,
        name: config.machineName,
        platform: process.platform,
        lastSeenAt: Date.now(),
      };
      await atomicWriteFile(
        path.join(this.options.settingsStore.dataDir, "sessions", config.machineKey, "machine.json"),
        `${JSON.stringify(meta, null, 2)}\n`,
        0o600,
      );
    } catch (error) {
      this.options.log(
        `[server] 写入本机机器信息失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
