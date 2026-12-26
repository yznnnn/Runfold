import * as crypto from "node:crypto";
import * as path from "node:path";
import type * as vscode from "vscode";
import {
  DEFAULT_CONTEXT_WINDOW,
  type AgentConfig,
  type ModelParams,
  type SearchProviderId,
} from "@runfold/agent-core";
import { resolveProviderPreset } from "@runfold/llm";
import type {
  ModelSourceInfo,
  PublicConfig,
  SaveGlobalSettingsInput,
  SaveSourceInput,
  SpeechLanguage,
} from "@runfold/protocol";
import { atomicWriteJson, readJsonWithRetry } from "./storage.ts";

const CONFIG_KEY = "runfold.config";
const API_KEY_SECRET = "runfold.apiKey";
const SEARCH_API_KEY_SECRET = "runfold.searchApiKey";
const CONFIG_SCHEMA_VERSION = 3;
const SPEECH_LANGUAGES: readonly SpeechLanguage[] = ["auto", "zh", "en"];
const CREDENTIALS_SCHEMA_VERSION = 2;
const MIN_CONTEXT_WINDOW = 1024;
const MAX_CONTEXT_WINDOW = 2_000_000;

export const DEFAULT_CONFIG: AgentConfig = {
  provider: "mock",
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  searchProvider: "deepseek",
  supportsVision: true,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
};

/** 下发给 Webview 的配置视图：只暴露是否已保存凭据，不包含明文 Key */
export function toPublicConfig(
  config: AgentConfig,
  apiKey: string | undefined,
  searchApiKey: string | undefined,
): PublicConfig {
  return { ...config, hasApiKey: Boolean(apiKey), hasSearchApiKey: Boolean(searchApiKey) };
}

export function normalizeContextWindow(raw: unknown): number {
  const value = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : Number.NaN;
  if (!Number.isFinite(value)) {
    return DEFAULT_CONTEXT_WINDOW;
  }
  return Math.min(MAX_CONTEXT_WINDOW, Math.max(MIN_CONTEXT_WINDOW, value));
}

export interface LoadedConfig {
  config: AgentConfig;
  apiKey?: string;
  searchApiKey?: string;
}

export interface SavedSourceResult {
  source: ModelSourceInfo;
  /** 该来源当前生效的 API Key（用于拉取模型列表） */
  apiKey?: string;
}

export interface ResolvedSourceEntry {
  id: string;
  provider: string;
  baseUrl: string;
  apiKey?: string;
}

interface StoredSource {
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

interface StoredSpeechSettings {
  language: SpeechLanguage;
  modelDir?: string;
}

export interface SpeechSettings {
  language: SpeechLanguage;
  modelDir?: string;
}

interface StoredSettings {
  schemaVersion: 3;
  activeSourceId: string;
  searchProvider: SearchProviderId;
  sources: StoredSource[];
  speech: StoredSpeechSettings;
}

interface CredentialState {
  sourceApiKeys: Record<string, string>;
  searchApiKey?: string;
}

function normalizeText(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function normalizeParams(raw: unknown): ModelParams | undefined {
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

/** 旧版（schemaVersion 1）平铺配置归一化 */
function normalizeLegacyConfig(raw: unknown): AgentConfig {
  const stored =
    raw && typeof raw === "object" ? (raw as Partial<AgentConfig>) : ({} as Partial<AgentConfig>);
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

function normalizeSpeechSettings(raw: unknown): StoredSpeechSettings {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const language = SPEECH_LANGUAGES.includes(record.language as SpeechLanguage)
    ? (record.language as SpeechLanguage)
    : "auto";
  const modelDir = normalizeText(record.modelDir);
  return { language, ...(modelDir ? { modelDir } : {}) };
}

function settingsFromLegacy(raw: unknown): StoredSettings {
  const config = normalizeLegacyConfig(raw);
  const source = createSourceFromConfig(config);
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    activeSourceId: source.id,
    searchProvider: config.searchProvider,
    sources: [source],
    speech: normalizeSpeechSettings(undefined),
  };
}

function normalizeV2Settings(raw: Record<string, unknown>): StoredSettings | undefined {
  if (!Array.isArray(raw.sources)) {
    return undefined;
  }
  const sources: StoredSource[] = [];
  const seen = new Set<string>();
  for (const item of raw.sources) {
    const source = normalizeStoredSource(item);
    if (!source || seen.has(source.id)) {
      continue;
    }
    seen.add(source.id);
    sources.push(source);
  }
  if (sources.length === 0) {
    return undefined;
  }
  const activeRaw = normalizeText(raw.activeSourceId);
  const activeSourceId = sources.some((source) => source.id === activeRaw)
    ? activeRaw!
    : sources[0].id;
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    activeSourceId,
    searchProvider: raw.searchProvider === "off" ? "off" : "deepseek",
    sources,
    speech: normalizeSpeechSettings(raw.speech),
  };
}

function normalizeCredentialsV2(raw: Record<string, unknown>): CredentialState {
  const sourceApiKeys: Record<string, string> = {};
  if (raw.sourceApiKeys && typeof raw.sourceApiKeys === "object") {
    for (const [id, value] of Object.entries(raw.sourceApiKeys as Record<string, unknown>)) {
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
): CredentialState {
  const apiKey = normalizeText(raw.apiKey);
  const searchApiKey = normalizeText(raw.searchApiKey);
  return {
    sourceApiKeys: apiKey ? { [activeSourceId]: apiKey } : {},
    ...(searchApiKey ? { searchApiKey } : {}),
  };
}

function toAgentConfig(state: StoredSettings, source: StoredSource): AgentConfig {
  return {
    provider: source.provider,
    baseUrl: source.baseUrl,
    model: source.model,
    searchProvider: state.searchProvider,
    supportsVision: source.supportsVision,
    contextWindow: source.contextWindow,
    ...(source.params ? { params: source.params } : {}),
  };
}

/** 配置与凭据统一存放在 <globalStorageUri>/settings.json 与 credentials.json */
export class ConfigStore {
  private readonly settingsPath: string;
  private readonly credentialsPath: string;
  private settingsStatePromise?: Promise<StoredSettings>;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: (line: string) => void,
  ) {
    const dataDir = context.globalStorageUri.fsPath;
    this.settingsPath = path.join(dataDir, "settings.json");
    this.credentialsPath = path.join(dataDir, "credentials.json");
  }

  /** 读取当前激活来源解析出的模型配置与全局搜索凭据 */
  async load(): Promise<LoadedConfig> {
    const state = await this.loadSettingsState();
    const credentials = await this.loadCredentialsState(state.activeSourceId);
    const active = state.sources.find((source) => source.id === state.activeSourceId) ?? state.sources[0];
    const apiKey = credentials.sourceApiKeys[active.id];
    return {
      config: toAgentConfig(state, active),
      ...(apiKey ? { apiKey } : {}),
      ...(credentials.searchApiKey ? { searchApiKey: credentials.searchApiKey } : {}),
    };
  }

  async listSources(): Promise<ModelSourceInfo[]> {
    const state = await this.loadSettingsState();
    const credentials = await this.loadCredentialsState(state.activeSourceId);
    return state.sources.map((source) => ({
      id: source.id,
      name: source.name,
      provider: source.provider,
      baseUrl: source.baseUrl,
      model: source.model,
      supportsVision: source.supportsVision,
      contextWindow: source.contextWindow,
      ...(source.params ? { params: source.params } : {}),
      hasApiKey: Boolean(credentials.sourceApiKeys[source.id]),
      active: source.id === state.activeSourceId,
    }));
  }

  /** 供扩展侧批量拉取各来源模型列表使用（包含各自 API Key，不下发给 Webview） */
  async loadResolvedSources(): Promise<ResolvedSourceEntry[]> {
    const state = await this.loadSettingsState();
    const credentials = await this.loadCredentialsState(state.activeSourceId);
    return state.sources.map((source) => ({
      id: source.id,
      provider: source.provider,
      baseUrl: source.baseUrl,
      ...(credentials.sourceApiKeys[source.id]
        ? { apiKey: credentials.sourceApiKeys[source.id] }
        : {}),
    }));
  }

  /**
   * 旧版本会把 disableCopilotChat 写入 settings.json 并设置 chat.disableAIFeatures=true。
   * 读取并清理该字段，返回旧版本是否曾禁用 Copilot Chat，供启动时恢复系统设置。
   */
  async consumeLegacyCopilotChatPreference(): Promise<boolean> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.settingsPath, this.log);
    if (result.status === "ok" && result.value && typeof result.value === "object") {
      const legacy = result.value;
      if (Array.isArray(legacy.sources)) {
        return false;
      }
      if ("disableCopilotChat" in legacy) {
        const disabled = legacy.disableCopilotChat === true;
        try {
          await this.writeSettingsState(settingsFromLegacy(legacy));
        } catch (error) {
          this.log(
            `[storage] 清理旧 Copilot Chat 配置失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return disabled;
      }
      return false;
    }
    if (result.status === "missing") {
      const legacy = this.context.globalState.get<Record<string, unknown>>(CONFIG_KEY);
      return legacy?.disableCopilotChat === true;
    }
    return false;
  }

  async saveSource(input: SaveSourceInput): Promise<SavedSourceResult> {
    const state = await this.loadSettingsState();
    const credentials = await this.loadCredentialsState(state.activeSourceId);
    const preset = resolveProviderPreset(input.provider);
    const existingIndex = input.id
      ? state.sources.findIndex((source) => source.id === input.id)
      : -1;
    if (input.id && existingIndex < 0) {
      throw new Error("要编辑的模型来源不存在");
    }
    const existing = existingIndex >= 0 ? state.sources[existingIndex] : undefined;
    const providerChanged = Boolean(existing && existing.provider !== preset.id);
    const fields = {
      provider: preset.id,
      baseUrl: normalizeText(input.baseUrl) ?? (preset.defaultBaseUrl || DEFAULT_CONFIG.baseUrl),
      // 编辑来源且 Provider 未变时保留已选模型与能力，避免仅改连接参数时重置模型状态
      model:
        normalizeText(input.model) ??
        (existing && !providerChanged ? existing.model : preset.defaultModel || DEFAULT_CONFIG.model),
      supportsVision:
        typeof input.supportsVision === "boolean"
          ? input.supportsVision
          : existing && !providerChanged
            ? existing.supportsVision
            : preset.defaultSupportsVision,
      contextWindow: normalizeContextWindow(
        input.contextWindow ??
          (existing && !providerChanged ? existing.contextWindow : preset.defaultContextWindow),
      ),
    };
    const params =
      normalizeParams(input.params) ?? (providerChanged ? undefined : existing?.params);
    const name =
      normalizeText(input.name) ??
      (existingIndex >= 0 ? state.sources[existingIndex].name : preset.label);
    let id: string;
    if (existingIndex >= 0) {
      id = state.sources[existingIndex].id;
      state.sources[existingIndex] = {
        ...state.sources[existingIndex],
        ...fields,
        ...(params ? { params } : {}),
        name,
        updatedAt: Date.now(),
      };
    } else {
      id = crypto.randomUUID();
      state.sources.push({ id, name, ...fields, ...(params ? { params } : {}), updatedAt: Date.now() });
      // 新建来源默认切换为当前使用，减少用户再点一次的手动操作
      state.activeSourceId = id;
    }
    const inputKey = normalizeText(input.apiKey);
    if (inputKey) {
      credentials.sourceApiKeys[id] = inputKey;
    }
    await this.writeSettingsState(state);
    await this.writeCredentialsState(credentials);
    const apiKey = credentials.sourceApiKeys[id];
    return {
      source: {
        id,
        name,
        ...fields,
        ...(params ? { params } : {}),
        hasApiKey: Boolean(apiKey),
        active: id === state.activeSourceId,
      },
      ...(apiKey ? { apiKey } : {}),
    };
  }

  /** 复制来源：复用连接配置、模型与 API Key，生成一张非当前使用的新卡片 */
  async duplicateSource(id: string): Promise<ModelSourceInfo> {
    const state = await this.loadSettingsState();
    const original = state.sources.find((source) => source.id === id);
    if (!original) {
      throw new Error("要复制的模型来源不存在");
    }
    const credentials = await this.loadCredentialsState(state.activeSourceId);
    const baseName = `${original.name} 副本`;
    const existingNames = new Set(state.sources.map((source) => source.name));
    let name = baseName;
    for (let index = 2; existingNames.has(name); index += 1) {
      name = `${baseName} ${index}`;
    }
    const newId = crypto.randomUUID();
    state.sources.push({
      ...original,
      id: newId,
      name,
      updatedAt: Date.now(),
    });
    const originalKey = credentials.sourceApiKeys[id];
    if (originalKey) {
      credentials.sourceApiKeys[newId] = originalKey;
    }
    await this.writeSettingsState(state);
    await this.writeCredentialsState(credentials);
    return {
      id: newId,
      name,
      provider: original.provider,
      baseUrl: original.baseUrl,
      model: original.model,
      supportsVision: original.supportsVision,
      contextWindow: original.contextWindow,
      ...(original.params ? { params: original.params } : {}),
      hasApiKey: Boolean(originalKey),
      active: false,
    };
  }

  async activateSource(id: string): Promise<void> {
    const state = await this.loadSettingsState();
    if (!state.sources.some((source) => source.id === id)) {
      throw new Error("模型来源不存在");
    }
    if (state.activeSourceId === id) {
      return;
    }
    state.activeSourceId = id;
    await this.writeSettingsState(state);
  }

  async deleteSource(id: string): Promise<void> {
    const state = await this.loadSettingsState();
    const index = state.sources.findIndex((source) => source.id === id);
    if (index < 0) {
      throw new Error("模型来源不存在");
    }
    if (state.sources.length <= 1) {
      throw new Error("至少保留一个模型来源");
    }
    state.sources.splice(index, 1);
    if (state.activeSourceId === id) {
      state.activeSourceId = state.sources[0].id;
    }
    await this.writeSettingsState(state);
    const credentials = await this.loadCredentialsState(state.activeSourceId);
    if (credentials.sourceApiKeys[id]) {
      delete credentials.sourceApiKeys[id];
      await this.writeCredentialsState(credentials);
    }
  }

  async getSpeechSettings(): Promise<SpeechSettings> {
    const state = await this.loadSettingsState();
    return {
      language: state.speech.language,
      ...(state.speech.modelDir ? { modelDir: state.speech.modelDir } : {}),
    };
  }

  /** 更新本地语音设置：modelDir 传 null 恢复默认目录，缺省表示不修改 */
  async updateSpeechSettings(patch: {
    modelDir?: string | null;
    language?: SpeechLanguage;
  }): Promise<SpeechSettings> {
    const state = await this.loadSettingsState();
    if (patch.modelDir !== undefined) {
      const normalized = normalizeText(patch.modelDir ?? undefined);
      if (normalized) {
        state.speech.modelDir = path.resolve(normalized);
      } else {
        delete state.speech.modelDir;
      }
    }
    if (patch.language !== undefined && SPEECH_LANGUAGES.includes(patch.language)) {
      state.speech.language = patch.language;
    }
    await this.writeSettingsState(state);
    return {
      language: state.speech.language,
      ...(state.speech.modelDir ? { modelDir: state.speech.modelDir } : {}),
    };
  }

  async saveGlobalSettings(input: SaveGlobalSettingsInput): Promise<void> {
    const state = await this.loadSettingsState();
    const credentials = await this.loadCredentialsState(state.activeSourceId);
    state.searchProvider = input.searchProvider === "off" ? "off" : "deepseek";
    const searchApiKey = normalizeText(input.searchApiKey);
    if (searchApiKey) {
      credentials.searchApiKey = searchApiKey;
    }
    await this.writeSettingsState(state);
    await this.writeCredentialsState(credentials);
  }

  /** 合并并发读取，避免首次启动时多个入口同时触发旧数据迁移 */
  private loadSettingsState(): Promise<StoredSettings> {
    if (!this.settingsStatePromise) {
      this.settingsStatePromise = this.readSettingsState().finally(() => {
        this.settingsStatePromise = undefined;
      });
    }
    return this.settingsStatePromise;
  }

  private async readSettingsState(): Promise<StoredSettings> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.settingsPath, this.log);
    if (result.status === "ok" && result.value && typeof result.value === "object") {
      const raw = result.value;
      const normalized = normalizeV2Settings(raw);
      if (normalized) {
        if (raw.schemaVersion !== CONFIG_SCHEMA_VERSION) {
          try {
            await this.writeSettingsState(normalized);
          } catch (error) {
            this.log(
              `[storage] 规范化 settings.json 失败：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        return normalized;
      }
      const migrated = settingsFromLegacy(raw);
      await this.writeSettingsState(migrated);
      this.log("[storage] 已将旧版单来源配置迁移为多来源配置");
      return migrated;
    }
    if (result.status === "missing") {
      const legacy = this.context.globalState.get<Record<string, unknown>>(CONFIG_KEY);
      if (legacy !== undefined) {
        const migrated = settingsFromLegacy(legacy);
        await this.writeSettingsState(migrated);
        await this.context.globalState.update(CONFIG_KEY, undefined);
        this.log("[storage] 已将 globalState 配置迁移到 settings.json");
        return migrated;
      }
    }
    const fallback = settingsFromLegacy(undefined);
    try {
      await this.writeSettingsState(fallback);
    } catch (error) {
      this.log(
        `[storage] 初始化 settings.json 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return fallback;
  }

  private async loadCredentialsState(activeSourceId: string): Promise<CredentialState> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.credentialsPath, this.log);
    if (result.status === "ok" && result.value && typeof result.value === "object") {
      const raw = result.value;
      if (raw.schemaVersion === CREDENTIALS_SCHEMA_VERSION) {
        return normalizeCredentialsV2(raw);
      }
      const migrated = normalizeLegacyCredentials(raw, activeSourceId);
      if (migrated.searchApiKey || Object.keys(migrated.sourceApiKeys).length > 0) {
        try {
          await this.writeCredentialsState(migrated);
          this.log("[storage] 已将旧版凭据迁移为按来源存储");
        } catch (error) {
          this.log(
            `[storage] 迁移 credentials.json 失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return migrated;
    }
    if (result.status === "missing") {
      const [apiKey, searchApiKey] = await Promise.all([
        this.context.secrets.get(API_KEY_SECRET),
        this.context.secrets.get(SEARCH_API_KEY_SECRET),
      ]);
      const normalized = normalizeLegacyCredentials(
        { apiKey: apiKey ?? undefined, searchApiKey: searchApiKey ?? undefined },
        activeSourceId,
      );
      if (!normalized.searchApiKey && Object.keys(normalized.sourceApiKeys).length === 0) {
        return normalized;
      }
      try {
        await this.writeCredentialsState(normalized);
        await Promise.all([
          apiKey ? this.context.secrets.delete(API_KEY_SECRET) : Promise.resolve(),
          searchApiKey ? this.context.secrets.delete(SEARCH_API_KEY_SECRET) : Promise.resolve(),
        ]);
        this.log("[storage] 已将 SecretStorage 凭据迁移到 credentials.json");
      } catch (error) {
        this.log(
          `[storage] 迁移 credentials.json 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return normalized;
    }
    return { sourceApiKeys: {} };
  }

  private async writeSettingsState(state: StoredSettings): Promise<void> {
    await atomicWriteJson(this.settingsPath, state);
  }

  private async writeCredentialsState(credentials: CredentialState): Promise<void> {
    const sourceApiKeys = credentials.sourceApiKeys;
    await atomicWriteJson(
      this.credentialsPath,
      {
        schemaVersion: CREDENTIALS_SCHEMA_VERSION,
        ...(credentials.searchApiKey ? { searchApiKey: credentials.searchApiKey } : {}),
        ...(Object.keys(sourceApiKeys).length > 0 ? { sourceApiKeys } : {}),
      },
      0o600,
    );
  }
}
