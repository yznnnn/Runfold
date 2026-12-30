import * as crypto from "node:crypto";
import * as path from "node:path";
import type { AgentConfig, ModelParams } from "@runfold/core";
import { resolveProviderPreset } from "@runfold/llm";
import type {
  ModelSourceInfo,
  PublicConfig,
  SaveGlobalSettingsInput,
  SaveSourceInput,
  SpeechLanguage,
} from "@runfold/protocol";
import {
  DEFAULT_CONFIG,
  normalizeContextWindow,
  normalizeParams,
  normalizeText,
  type RunfoldSettings,
  type SettingsStore,
  type SpeechSettings,
  type StoredSource,
} from "./settings/settings-store.ts";

export { DEFAULT_CONFIG, normalizeContextWindow };
export type { SpeechSettings };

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

/** 下发给 Webview 的配置视图：只暴露是否已保存凭据，不包含明文 Key */
export function toPublicConfig(
  config: AgentConfig,
  apiKey: string | undefined,
  searchApiKey: string | undefined,
): PublicConfig {
  return { ...config, hasApiKey: Boolean(apiKey), hasSearchApiKey: Boolean(searchApiKey) };
}

function activeSourceOf(state: RunfoldSettings): StoredSource {
  return (
    state.models.sources.find((source) => source.id === state.models.activeSourceId) ??
    state.models.sources[0]
  );
}

function toAgentConfig(state: RunfoldSettings, source: StoredSource): AgentConfig {
  return {
    provider: source.provider,
    baseUrl: source.baseUrl,
    model: source.model,
    searchProvider: state.models.searchProvider,
    supportsVision: source.supportsVision,
    contextWindow: source.contextWindow,
    ...(source.params ? { params: source.params } : {}),
  };
}

/** 模型来源与全局设置门面：读写统一 settings.json 的 models / speech / secrets 域 */
export class ConfigStore {
  constructor(private readonly settingsStore: SettingsStore) {}

  /** 读取当前激活来源解析出的模型配置与全局搜索凭据 */
  async load(): Promise<LoadedConfig> {
    const state = await this.settingsStore.read();
    const active = activeSourceOf(state);
    const apiKey = state.secrets.sourceApiKeys[active.id];
    return {
      config: toAgentConfig(state, active),
      ...(apiKey ? { apiKey } : {}),
      ...(state.secrets.searchApiKey ? { searchApiKey: state.secrets.searchApiKey } : {}),
    };
  }

  async listSources(): Promise<ModelSourceInfo[]> {
    const state = await this.settingsStore.read();
    return state.models.sources.map((source) => ({
      id: source.id,
      name: source.name,
      provider: source.provider,
      baseUrl: source.baseUrl,
      model: source.model,
      supportsVision: source.supportsVision,
      contextWindow: source.contextWindow,
      ...(source.params ? { params: source.params } : {}),
      hasApiKey: Boolean(state.secrets.sourceApiKeys[source.id]),
      active: source.id === state.models.activeSourceId,
    }));
  }

  /** 供扩展侧批量拉取各来源模型列表使用（包含各自 API Key，不下发给 Webview） */
  async loadResolvedSources(): Promise<ResolvedSourceEntry[]> {
    const state = await this.settingsStore.read();
    return state.models.sources.map((source) => ({
      id: source.id,
      provider: source.provider,
      baseUrl: source.baseUrl,
      ...(state.secrets.sourceApiKeys[source.id]
        ? { apiKey: state.secrets.sourceApiKeys[source.id] }
        : {}),
    }));
  }

  /**
   * 旧版本会把 disableCopilotChat 写入配置。读取迁移时捕获的标记，
   * 供启动时恢复系统设置。
   */
  async consumeLegacyCopilotChatPreference(): Promise<boolean> {
    return this.settingsStore.consumeLegacyCopilotChatPreference();
  }

  async saveSource(input: SaveSourceInput): Promise<SavedSourceResult> {
    return this.settingsStore.update((draft) => {
      const models = draft.models;
      const secrets = draft.secrets;
      const preset = resolveProviderPreset(input.provider);
      const existingIndex = input.id
        ? models.sources.findIndex((source) => source.id === input.id)
        : -1;
      if (input.id && existingIndex < 0) {
        throw new Error("要编辑的模型来源不存在");
      }
      const existing = existingIndex >= 0 ? models.sources[existingIndex] : undefined;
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
        (existingIndex >= 0 ? models.sources[existingIndex].name : preset.label);
      let id: string;
      if (existingIndex >= 0) {
        id = models.sources[existingIndex].id;
        models.sources[existingIndex] = {
          ...models.sources[existingIndex],
          ...fields,
          ...(params ? { params } : {}),
          name,
          updatedAt: Date.now(),
        };
      } else {
        id = crypto.randomUUID();
        models.sources.push({ id, name, ...fields, ...(params ? { params } : {}), updatedAt: Date.now() });
        // 新建来源默认切换为当前使用，减少用户再点一次的手动操作
        models.activeSourceId = id;
      }
      const inputKey = normalizeText(input.apiKey);
      if (inputKey) {
        secrets.sourceApiKeys[id] = inputKey;
      }
      const apiKey = secrets.sourceApiKeys[id];
      return {
        source: {
          id,
          name,
          ...fields,
          ...(params ? { params } : {}),
          hasApiKey: Boolean(apiKey),
          active: id === models.activeSourceId,
        },
        ...(apiKey ? { apiKey } : {}),
      };
    });
  }

  /** 复制来源：复用连接配置、模型与 API Key，生成一张非当前使用的新卡片 */
  async duplicateSource(id: string): Promise<ModelSourceInfo> {
    return this.settingsStore.update((draft) => {
      const models = draft.models;
      const original = models.sources.find((source) => source.id === id);
      if (!original) {
        throw new Error("要复制的模型来源不存在");
      }
      const baseName = `${original.name} 副本`;
      const existingNames = new Set(models.sources.map((source) => source.name));
      let name = baseName;
      for (let index = 2; existingNames.has(name); index += 1) {
        name = `${baseName} ${index}`;
      }
      const newId = crypto.randomUUID();
      models.sources.push({
        ...original,
        id: newId,
        name,
        updatedAt: Date.now(),
      });
      const originalKey = draft.secrets.sourceApiKeys[id];
      if (originalKey) {
        draft.secrets.sourceApiKeys[newId] = originalKey;
      }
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
    });
  }

  async activateSource(id: string): Promise<void> {
    await this.settingsStore.update((draft) => {
      if (!draft.models.sources.some((source) => source.id === id)) {
        throw new Error("模型来源不存在");
      }
      if (draft.models.activeSourceId === id) {
        return;
      }
      draft.models.activeSourceId = id;
    });
  }

  async deleteSource(id: string): Promise<void> {
    await this.settingsStore.update((draft) => {
      const models = draft.models;
      const index = models.sources.findIndex((source) => source.id === id);
      if (index < 0) {
        throw new Error("模型来源不存在");
      }
      if (models.sources.length <= 1) {
        throw new Error("至少保留一个模型来源");
      }
      models.sources.splice(index, 1);
      if (models.activeSourceId === id) {
        models.activeSourceId = models.sources[0].id;
      }
      delete draft.secrets.sourceApiKeys[id];
    });
  }

  async getSpeechSettings(): Promise<SpeechSettings> {
    const state = await this.settingsStore.read();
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
    return this.settingsStore.update((draft) => {
      if (patch.modelDir !== undefined) {
        const normalized = normalizeText(patch.modelDir ?? undefined);
        if (normalized) {
          draft.speech.modelDir = path.resolve(normalized);
        } else {
          delete draft.speech.modelDir;
        }
      }
      if (
        patch.language !== undefined &&
        (patch.language === "auto" || patch.language === "zh" || patch.language === "en")
      ) {
        draft.speech.language = patch.language;
      }
      return {
        language: draft.speech.language,
        ...(draft.speech.modelDir ? { modelDir: draft.speech.modelDir } : {}),
      };
    });
  }

  async saveGlobalSettings(input: SaveGlobalSettingsInput): Promise<void> {
    await this.settingsStore.update((draft) => {
      draft.models.searchProvider = input.searchProvider === "off" ? "off" : "deepseek";
      const searchApiKey = normalizeText(input.searchApiKey);
      if (searchApiKey) {
        draft.secrets.searchApiKey = searchApiKey;
      }
    });
  }
}
