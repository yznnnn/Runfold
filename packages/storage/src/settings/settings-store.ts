import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  DEFAULT_CONTEXT_WINDOW,
  type AgentConfig,
  type ModelParams,
  type SearchProviderId,
} from "@runfold/agent-core";
import {
  normalizeSiwcStoreData,
  resolveProviderPreset,
  type SiwcStoreData,
} from "@runfold/llm";
import type { SpeechLanguage } from "@runfold/protocol";
import { normalizeMcpConfig, type McpServerConfig } from "./mcp-config.ts";
import { SPEECH_MODEL_ID } from "../resources/speech-model-files.ts";
import { atomicWriteJson, readJsonWithRetry } from "../core/storage.ts";

const SETTINGS_SCHEMA_VERSION = 4;
const SETTINGS_FILE_MODE = 0o600;
const LEGACY_CONFIG_KEY = "runfold.config";
const LEGACY_API_KEY_SECRET = "runfold.apiKey";
const LEGACY_SEARCH_API_KEY_SECRET = "runfold.searchApiKey";
const LEGACY_COMPANION_FILES = [
  "credentials.json",
  "siwc.json",
  "mcp.json",
  "browser.json",
  "skills.json",
] as const;
const LEGACY_SPEECH_DIR = "speech-models";
const RESOURCES_DIR = "resources";

const MIN_CONTEXT_WINDOW = 1024;
const MAX_CONTEXT_WINDOW = 2_000_000;
const SPEECH_LANGUAGES: readonly SpeechLanguage[] = ["auto", "zh", "en"];

export const DEFAULT_CONFIG: AgentConfig = {
  provider: "mock",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  searchProvider: "deepseek",
  supportsVision: true,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
};

export interface StoredSource {
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
  model: string;
  supportsVision: boolean;
  contextWindow: number;
  params?: ModelParams;
  updatedAt: number;
}

export interface ModelsSettings {
  activeSourceId: string;
  searchProvider: SearchProviderId;
  sources: StoredSource[];
}

export interface SpeechSettings {
  language: SpeechLanguage;
  modelDir?: string;
}

export interface BrowserSettings {
  enabled: boolean;
}

export interface ComputerSettings {
  enabled: boolean;
}

export interface McpSettings {
  servers: Record<string, McpServerConfig>;
}

export interface SkillsSettings {
  disabled: string[];
  approved: string[];
}

export interface SecretsSettings {
  sourceApiKeys: Record<string, string>;
  searchApiKey?: string;
  siwc?: SiwcStoreData;
}

/** 统一 settings.json 的完整结构：按域组织，单文件原子写 */
export interface RunfoldSettings {
  schemaVersion: 4;
  models: ModelsSettings;
  speech: SpeechSettings;
  browser: BrowserSettings;
  computer: ComputerSettings;
  mcp: McpSettings;
  skills: SkillsSettings;
  secrets: SecretsSettings;
}

/** 宿主注入的结构化上下文：只用于旧数据迁移，不依赖 VS Code 类型 */
export interface SettingsStoreContext {
  globalStorageUri: { fsPath: string };
  globalState: {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): PromiseLike<void>;
  };
  secrets: {
    get(key: string): PromiseLike<string | undefined>;
    delete(key: string): PromiseLike<void>;
    store(key: string, value: string): PromiseLike<void>;
  };
}

export function normalizeContextWindow(raw: unknown): number {
  const value = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : Number.NaN;
  if (!Number.isFinite(value)) {
    return DEFAULT_CONTEXT_WINDOW;
  }
  return Math.min(MAX_CONTEXT_WINDOW, Math.max(MIN_CONTEXT_WINDOW, value));
}

export function normalizeText(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export function normalizeParams(raw: unknown): ModelParams | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const result: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      result[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? (result as ModelParams) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLegacyConfig(raw: Record<string, unknown>): AgentConfig {
  const stored = raw as Partial<AgentConfig>;
  const preset = resolveProviderPreset(typeof stored.provider === "string" ? stored.provider : undefined);
  return {
    provider: preset.id,
    baseUrl: normalizeText(stored.baseUrl) ?? (preset.defaultBaseUrl || DEFAULT_CONFIG.baseUrl),
    model: normalizeText(stored.model) ?? (preset.defaultModel || DEFAULT_CONFIG.model),
    searchProvider: stored.searchProvider === "off" ? "off" : "deepseek",
    supportsVision:
      typeof stored.supportsVision === "boolean"
        ? stored.supportsVision
        : preset.defaultSupportsVision,
    contextWindow: normalizeContextWindow(stored.contextWindow ?? preset.defaultContextWindow),
  };
}

function createSourceFromConfig(config: AgentConfig): StoredSource {
  const preset = resolveProviderPreset(config.provider);
  return {
    id: crypto.randomUUID(),
    name: preset.label,
    provider: preset.id,
    baseUrl: config.baseUrl,
    model: config.model,
    supportsVision: config.supportsVision,
    contextWindow: config.contextWindow,
    updatedAt: Date.now(),
  };
}

function normalizeStoredSource(raw: unknown): StoredSource | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const preset = resolveProviderPreset(typeof record.provider === "string" ? record.provider : undefined);
  const params = normalizeParams(record.params);
  return {
    id: normalizeText(record.id) ?? crypto.randomUUID(),
    name: normalizeText(record.name) ?? preset.label,
    provider: preset.id,
    baseUrl: normalizeText(record.baseUrl) ?? (preset.defaultBaseUrl || DEFAULT_CONFIG.baseUrl),
    model: normalizeText(record.model) ?? (preset.defaultModel || DEFAULT_CONFIG.model),
    supportsVision:
      typeof record.supportsVision === "boolean"
        ? record.supportsVision
        : preset.defaultSupportsVision,
    contextWindow: normalizeContextWindow(record.contextWindow ?? preset.defaultContextWindow),
    ...(params ? { params } : {}),
    updatedAt:
      typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : Date.now(),
  };
}

function normalizeModelsDomain(raw: unknown): ModelsSettings {
  const record = isRecord(raw) ? raw : {};
  const sources: StoredSource[] = [];
  const seen = new Set<string>();
  if (Array.isArray(record.sources)) {
    for (const item of record.sources) {
      const source = normalizeStoredSource(item);
      if (!source || seen.has(source.id)) {
        continue;
      }
      seen.add(source.id);
      sources.push(source);
    }
  }
  if (sources.length === 0) {
    sources.push(createSourceFromConfig(DEFAULT_CONFIG));
  }
  const activeRaw = normalizeText(record.activeSourceId);
  const activeSourceId = sources.some((source) => source.id === activeRaw)
    ? activeRaw!
    : sources[0].id;
  return {
    activeSourceId,
    searchProvider: record.searchProvider === "off" ? "off" : "deepseek",
    sources,
  };
}

function modelsFromLegacySettings(raw: unknown): ModelsSettings {
  const record = isRecord(raw) ? raw : {};
  if (Array.isArray(record.sources)) {
    return normalizeModelsDomain(record);
  }
  const config = normalizeLegacyConfig(record);
  const source = createSourceFromConfig(config);
  return {
    activeSourceId: source.id,
    searchProvider: config.searchProvider,
    sources: [source],
  };
}

function normalizeSpeechSettings(raw: unknown): SpeechSettings {
  const record = isRecord(raw) ? raw : {};
  const language = SPEECH_LANGUAGES.includes(record.language as SpeechLanguage)
    ? (record.language as SpeechLanguage)
    : "auto";
  const modelDir = normalizeText(record.modelDir);
  return { language, ...(modelDir ? { modelDir } : {}) };
}

function normalizeBrowserSettings(raw: unknown): BrowserSettings {
  return { enabled: isRecord(raw) && raw.enabled === true };
}

export function normalizeComputerSettings(raw: unknown): ComputerSettings {
  return { enabled: isRecord(raw) && raw.enabled === true };
}

function normalizeSkillsSettings(raw: unknown): SkillsSettings {
  const record = isRecord(raw) ? raw : {};
  return {
    disabled: Array.isArray(record.disabled)
      ? record.disabled.filter((item): item is string => typeof item === "string")
      : [],
    approved: Array.isArray(record.approved)
      ? record.approved.filter((item): item is string => typeof item === "string")
      : [],
  };
}

function normalizeCredentialsV2(raw: Record<string, unknown>): {
  sourceApiKeys: Record<string, string>;
  searchApiKey?: string;
} {
  const sourceApiKeys: Record<string, string> = {};
  if (isRecord(raw.sourceApiKeys)) {
    for (const [id, value] of Object.entries(raw.sourceApiKeys)) {
      const normalized = normalizeText(value);
      if (normalized) {
        sourceApiKeys[id] = normalized;
      }
    }
  }
  const searchApiKey = normalizeText(raw.searchApiKey);
  return { sourceApiKeys, ...(searchApiKey ? { searchApiKey } : {}) };
}

function normalizeLegacyCredentials(
  raw: Record<string, unknown>,
  activeSourceId: string,
): { sourceApiKeys: Record<string, string>; searchApiKey?: string } {
  const apiKey = normalizeText(raw.apiKey);
  const searchApiKey = normalizeText(raw.searchApiKey);
  return {
    sourceApiKeys: apiKey ? { [activeSourceId]: apiKey } : {},
    ...(searchApiKey ? { searchApiKey } : {}),
  };
}

function normalizeSecretsDomain(raw: unknown, activeSourceId: string): SecretsSettings {
  const record = isRecord(raw) ? raw : {};
  const base = normalizeCredentialsV2(record);
  const siwc = normalizeSiwcStoreData(record.siwc);
  return {
    ...base,
    ...(siwc ? { siwc } : {}),
  };
}

function normalizeRunfoldSettings(
  raw: Record<string, unknown>,
  log: (line: string) => void,
): RunfoldSettings {
  const models = normalizeModelsDomain(raw.models);
  const mcp = normalizeMcpConfig(raw.mcp, log);
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    models,
    speech: normalizeSpeechSettings(raw.speech),
    browser: normalizeBrowserSettings(raw.browser),
    computer: normalizeComputerSettings(raw.computer),
    mcp: { servers: mcp.servers },
    skills: normalizeSkillsSettings(raw.skills),
    secrets: normalizeSecretsDomain(raw.secrets, models.activeSourceId),
  };
}

function createDefaultRunfoldSettings(log: (line: string) => void): RunfoldSettings {
  return normalizeRunfoldSettings({}, log);
}

/** 客户端模式下共享配置只读的统一错误提示 */
export const CLIENT_READONLY_SETTINGS_MESSAGE =
  "客户端模式配置由中心服务器统一管理，请在服务器上修改或切换到本地模式";

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 扩展唯一的用户数据写入方：统一管理 <dataDir>/settings.json 的
 * models / speech / browser / computer / mcp / skills / secrets 域，内存缓存 + 串行写队列 + 原子落盘。
 * 首次启动时把旧版分散文件与 globalState / SecretStorage 数据一次性迁移进本文件。
 */
export class SettingsStore {
  readonly dataDir: string;
  readonly filePath: string;
  private readonly readOnly: boolean;
  private state?: RunfoldSettings;
  private loading?: Promise<RunfoldSettings>;
  private chain: Promise<void> = Promise.resolve();
  private legacyCopilotChatDisabled = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly context: SettingsStoreContext,
    private readonly log: (line: string) => void,
    dataDir?: string,
    options?: { readOnly?: boolean },
  ) {
    this.dataDir = dataDir ?? context.globalStorageUri.fsPath;
    this.filePath = path.join(this.dataDir, "settings.json");
    this.readOnly = options?.readOnly === true;
  }

  /** 客户端模式返回 true：配置只读缓存，update 拒绝写入 */
  isReadOnly(): boolean {
    return this.readOnly;
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const listener of this.listeners) {
      try {
        const result: unknown = listener();
        if (result && typeof (result as Promise<unknown>).catch === "function") {
          void (result as Promise<unknown>).catch((error) => {
            this.log(`[storage] 配置变更监听器异常：${formatError(error)}`);
          });
        }
      } catch (error) {
        this.log(`[storage] 配置变更监听器异常：${formatError(error)}`);
      }
    }
  }

  async read(): Promise<RunfoldSettings> {
    return structuredClone(await this.ensureLoaded());
  }

  /** 串行地读取最新状态 → 修改副本 → 原子落盘 → 更新缓存；客户端模式直接拒绝 */
  async update<T>(mutate: (draft: RunfoldSettings) => T | Promise<T>): Promise<T> {
    if (this.readOnly) {
      throw new Error(CLIENT_READONLY_SETTINGS_MESSAGE);
    }
    const task = this.chain.then(async () => {
      const base = await this.ensureLoaded();
      const draft = structuredClone(base);
      const result = await mutate(draft);
      draft.schemaVersion = SETTINGS_SCHEMA_VERSION;
      await this.persist(draft);
      this.state = draft;
      this.notifyChange();
      return result;
    });
    this.chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /**
   * 客户端模式：用服务器返回的 settings.json 原始字节替换本地缓存与内存状态，
   * 原子写入缓存（0600）并发出变更通知，不触发旧数据迁移。
   */
  async applyRemoteSnapshot(payload: Buffer | string): Promise<RunfoldSettings> {
    const text = typeof payload === "string" ? payload : payload.toString("utf8");
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("服务器返回的 settings.json 无法解析");
    }
    if (!isRecord(raw)) {
      throw new Error("服务器返回的 settings.json 结构非法");
    }
    if (typeof raw.schemaVersion === "number" && raw.schemaVersion > SETTINGS_SCHEMA_VERSION) {
      this.log(
        `[storage] 服务器 settings.json schemaVersion ${raw.schemaVersion} 高于当前支持版本 ${SETTINGS_SCHEMA_VERSION}，尽力只读解析`,
      );
    }
    const doc = normalizeRunfoldSettings(raw, this.log);
    await atomicWriteJson(this.filePath, raw, SETTINGS_FILE_MODE);
    this.state = doc;
    this.loading = undefined;
    this.notifyChange();
    return structuredClone(doc);
  }

  /** 旧版本禁用了 Copilot Chat 时返回 true，供扩展启动时恢复系统设置 */
  async consumeLegacyCopilotChatPreference(): Promise<boolean> {
    await this.ensureLoaded();
    return this.legacyCopilotChatDisabled;
  }

  private ensureLoaded(): Promise<RunfoldSettings> {
    if (this.state) {
      return Promise.resolve(this.state);
    }
    if (!this.loading) {
      const loader = this.readOnly ? this.loadCacheOnly() : this.loadOrMigrate();
      this.loading = loader
        .then((state) => {
          this.state = state;
          return state;
        })
        .finally(() => {
          this.loading = undefined;
        });
    }
    return this.loading;
  }

  /** 客户端模式只读缓存加载：不迁移、不写盘、不清理旧文件 */
  private async loadCacheOnly(): Promise<RunfoldSettings> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.filePath, this.log);
    if (result.status === "ok" && isRecord(result.value)) {
      return normalizeRunfoldSettings(result.value, this.log);
    }
    if (result.status === "error") {
      this.log("[storage] 本地缓存 settings.json 无法解析，使用默认只读配置");
    }
    return createDefaultRunfoldSettings(this.log);
  }

  private async loadOrMigrate(): Promise<RunfoldSettings> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.filePath, this.log);
    if (
      result.status === "ok" &&
      isRecord(result.value) &&
      typeof result.value.schemaVersion === "number" &&
      result.value.schemaVersion >= SETTINGS_SCHEMA_VERSION
    ) {
      if (result.value.schemaVersion > SETTINGS_SCHEMA_VERSION) {
        this.log(
          `[storage] settings.json schemaVersion ${result.value.schemaVersion} 高于当前支持版本 ${SETTINGS_SCHEMA_VERSION}，尽力只读解析`,
        );
      }
      const doc = normalizeRunfoldSettings(result.value, this.log);
      if (await this.migrateSpeechLayout(doc)) {
        await this.persist(doc);
      }
      await this.cleanupLegacyFiles(LEGACY_COMPANION_FILES);
      return doc;
    }

    let legacySettings: Record<string, unknown> | undefined;
    let fromGlobalState = false;
    if (result.status === "ok" && isRecord(result.value)) {
      legacySettings = result.value;
      if (!Array.isArray(legacySettings.sources) && "disableCopilotChat" in legacySettings) {
        this.legacyCopilotChatDisabled = legacySettings.disableCopilotChat === true;
      }
    } else if (result.status === "missing") {
      const legacy = this.context.globalState.get<Record<string, unknown>>(LEGACY_CONFIG_KEY);
      if (isRecord(legacy)) {
        legacySettings = legacy;
        fromGlobalState = true;
        this.legacyCopilotChatDisabled = legacy.disableCopilotChat === true;
      }
    } else {
      this.log("[storage] 旧 settings.json 无法解析，按默认配置重新初始化");
    }

    const models = modelsFromLegacySettings(legacySettings);
    const doc: RunfoldSettings = {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      models,
      speech: normalizeSpeechSettings(legacySettings?.speech),
      browser: { enabled: false },
      computer: { enabled: false },
      mcp: { servers: normalizeMcpConfig(undefined, this.log).servers },
      skills: { disabled: [], approved: [] },
      secrets: { sourceApiKeys: {} },
    };

    const filesToCleanup = new Set<string>();
    const secretsToCleanup = await this.mergeLegacyCredentials(doc, filesToCleanup);
    await this.mergeLegacySiwc(doc, filesToCleanup);
    await this.mergeLegacyMcp(doc, filesToCleanup);
    await this.mergeLegacyBrowser(doc, filesToCleanup);
    await this.mergeLegacySkills(doc, filesToCleanup);
    await this.migrateSpeechLayout(doc);

    await this.persist(doc);
    await this.cleanupLegacyFiles([...filesToCleanup]);
    if (fromGlobalState) {
      try {
        await this.context.globalState.update(LEGACY_CONFIG_KEY, undefined);
      } catch (error) {
        this.log(`[storage] 清理旧 globalState 配置失败：${formatError(error)}`);
      }
    }
    if (secretsToCleanup.apiKey || secretsToCleanup.searchApiKey) {
      await Promise.all([
        secretsToCleanup.apiKey
          ? Promise.resolve(this.context.secrets.delete(LEGACY_API_KEY_SECRET)).catch((error) => {
              this.log(`[storage] 清理旧 API Key 失败：${formatError(error)}`);
            })
          : Promise.resolve(),
        secretsToCleanup.searchApiKey
          ? Promise.resolve(this.context.secrets.delete(LEGACY_SEARCH_API_KEY_SECRET)).catch((error) => {
              this.log(`[storage] 清理旧搜索 Key 失败：${formatError(error)}`);
            })
          : Promise.resolve(),
      ]);
    }
    this.log("[storage] 已迁移为统一 settings.json（schemaVersion 4）");
    return doc;
  }

  private async mergeLegacyCredentials(
    doc: RunfoldSettings,
    filesToCleanup: Set<string>,
  ): Promise<{ apiKey: boolean; searchApiKey: boolean }> {
    const file = path.join(this.dataDir, "credentials.json");
    const result = await readJsonWithRetry<Record<string, unknown>>(file, this.log);
    if (result.status === "ok" && isRecord(result.value)) {
      filesToCleanup.add("credentials.json");
      const record = result.value;
      const normalized =
        record.schemaVersion === 2 || isRecord(record.sourceApiKeys)
          ? normalizeCredentialsV2(record)
          : normalizeLegacyCredentials(record, doc.models.activeSourceId);
      doc.secrets.sourceApiKeys = normalized.sourceApiKeys;
      if (normalized.searchApiKey) {
        doc.secrets.searchApiKey = normalized.searchApiKey;
      }
      return { apiKey: false, searchApiKey: false };
    }
    if (result.status !== "missing") {
      filesToCleanup.add("credentials.json");
      return { apiKey: false, searchApiKey: false };
    }
    const [apiKey, searchApiKey] = await Promise.all([
      this.context.secrets.get(LEGACY_API_KEY_SECRET),
      this.context.secrets.get(LEGACY_SEARCH_API_KEY_SECRET),
    ]);
    const normalized = normalizeLegacyCredentials(
      { apiKey: apiKey ?? undefined, searchApiKey: searchApiKey ?? undefined },
      doc.models.activeSourceId,
    );
    doc.secrets.sourceApiKeys = normalized.sourceApiKeys;
    if (normalized.searchApiKey) {
      doc.secrets.searchApiKey = normalized.searchApiKey;
    }
    return { apiKey: Boolean(apiKey), searchApiKey: Boolean(searchApiKey) };
  }

  private async mergeLegacySiwc(
    doc: RunfoldSettings,
    filesToCleanup: Set<string>,
  ): Promise<void> {
    const file = path.join(this.dataDir, "siwc.json");
    const result = await readJsonWithRetry<Record<string, unknown>>(file, this.log);
    if (result.status === "missing") {
      return;
    }
    filesToCleanup.add("siwc.json");
    if (result.status !== "ok") {
      return;
    }
    const normalized = normalizeSiwcStoreData(result.value);
    if (normalized) {
      doc.secrets.siwc = normalized;
    }
  }

  private async mergeLegacyMcp(doc: RunfoldSettings, filesToCleanup: Set<string>): Promise<void> {
    const file = path.join(this.dataDir, "mcp.json");
    const result = await readJsonWithRetry<Record<string, unknown>>(file, this.log);
    if (result.status === "missing") {
      return;
    }
    filesToCleanup.add("mcp.json");
    if (result.status !== "ok") {
      return;
    }
    doc.mcp = { servers: normalizeMcpConfig(result.value, this.log).servers };
  }

  private async mergeLegacyBrowser(
    doc: RunfoldSettings,
    filesToCleanup: Set<string>,
  ): Promise<void> {
    const file = path.join(this.dataDir, "browser.json");
    const result = await readJsonWithRetry<Record<string, unknown>>(file, this.log);
    if (result.status === "missing") {
      return;
    }
    filesToCleanup.add("browser.json");
    if (result.status !== "ok") {
      return;
    }
    doc.browser = normalizeBrowserSettings(result.value);
  }

  private async mergeLegacySkills(
    doc: RunfoldSettings,
    filesToCleanup: Set<string>,
  ): Promise<void> {
    const file = path.join(this.dataDir, "skills.json");
    const result = await readJsonWithRetry<Record<string, unknown>>(file, this.log);
    if (result.status === "missing") {
      return;
    }
    filesToCleanup.add("skills.json");
    if (result.status !== "ok") {
      return;
    }
    doc.skills = normalizeSkillsSettings(result.value);
  }

  /** 旧默认目录 speech-models/ → resources/speech-models/；指向旧默认目录的 modelDir 恢复为默认 */
  private async migrateSpeechLayout(doc: RunfoldSettings): Promise<boolean> {
    const oldRoot = path.join(this.dataDir, LEGACY_SPEECH_DIR);
    const newRoot = path.join(this.dataDir, RESOURCES_DIR, "speech-models");
    const oldDefaultModelDir = path.join(oldRoot, SPEECH_MODEL_ID);
    let changed = false;
    if (doc.speech.modelDir && samePath(doc.speech.modelDir, oldDefaultModelDir)) {
      delete doc.speech.modelDir;
      changed = true;
    }
    try {
      if ((await pathExists(oldRoot)) && !(await pathExists(newRoot))) {
        await fs.mkdir(path.dirname(newRoot), { recursive: true });
        await fs.rename(oldRoot, newRoot);
        this.log("[storage] 已将 speech-models 迁移到 resources/speech-models");
      }
    } catch (error) {
      this.log(`[storage] 迁移语音模型目录失败：${formatError(error)}`);
    }
    return changed;
  }

  private async cleanupLegacyFiles(files: readonly string[]): Promise<void> {
    for (const file of files) {
      const target = path.join(this.dataDir, file);
      try {
        if (await pathExists(target)) {
          await fs.rm(target, { force: true });
          this.log(`[storage] 已清理旧数据文件：${file}`);
        }
      } catch (error) {
        this.log(`[storage] 清理旧数据文件 ${file} 失败：${formatError(error)}`);
      }
    }
  }

  private async persist(doc: RunfoldSettings): Promise<void> {
    await atomicWriteJson(this.filePath, doc, SETTINGS_FILE_MODE);
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
