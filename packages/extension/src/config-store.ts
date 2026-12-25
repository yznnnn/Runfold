import * as path from "node:path";
import type * as vscode from "vscode";
import { DEFAULT_CONTEXT_WINDOW, type AgentConfig } from "@native-agent/agent-core";
import { resolveProviderPreset } from "@native-agent/llm";
import type { PublicConfig, SaveConfigInput } from "@native-agent/protocol";
import { atomicWriteJson, readJsonWithRetry } from "./storage";

const CONFIG_KEY = "nativeAgent.config";
const API_KEY_SECRET = "nativeAgent.apiKey";
const SEARCH_API_KEY_SECRET = "nativeAgent.searchApiKey";
const CONFIG_SCHEMA_VERSION = 1;
const CREDENTIALS_SCHEMA_VERSION = 1;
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

interface StoredCredentials {
  schemaVersion?: unknown;
  apiKey?: unknown;
  searchApiKey?: unknown;
}

function normalizeConfig(raw: unknown): AgentConfig {
  const stored =
    raw && typeof raw === "object" ? (raw as Partial<AgentConfig>) : ({} as Partial<AgentConfig>);
  const preset = resolveProviderPreset(typeof stored.provider === "string" ? stored.provider : undefined);
  return {
    provider: preset.id,
    baseUrl:
      typeof stored.baseUrl === "string" && stored.baseUrl.trim()
        ? stored.baseUrl.trim()
        : preset.defaultBaseUrl || DEFAULT_CONFIG.baseUrl,
    model:
      typeof stored.model === "string" && stored.model.trim()
        ? stored.model.trim()
        : preset.defaultModel || DEFAULT_CONFIG.model,
    searchProvider: stored.searchProvider === "off" ? "off" : "deepseek",
    supportsVision:
      typeof stored.supportsVision === "boolean"
        ? stored.supportsVision
        : preset.defaultSupportsVision,
    contextWindow: normalizeContextWindow(stored.contextWindow ?? preset.defaultContextWindow),
  };
}

function normalizeCredentials(raw: unknown): { apiKey?: string; searchApiKey?: string } {
  const stored = raw && typeof raw === "object" ? (raw as StoredCredentials) : {};
  const apiKey =
    typeof stored.apiKey === "string" && stored.apiKey.trim() ? stored.apiKey.trim() : undefined;
  const searchApiKey =
    typeof stored.searchApiKey === "string" && stored.searchApiKey.trim()
      ? stored.searchApiKey.trim()
      : undefined;
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(searchApiKey ? { searchApiKey } : {}),
  };
}

/** 配置与凭据统一存放在 <globalStorageUri>/settings.json 与 credentials.json */
export class ConfigStore {
  private readonly settingsPath: string;
  private readonly credentialsPath: string;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: (line: string) => void,
  ) {
    const dataDir = context.globalStorageUri.fsPath;
    this.settingsPath = path.join(dataDir, "settings.json");
    this.credentialsPath = path.join(dataDir, "credentials.json");
  }

  async load(): Promise<LoadedConfig> {
    const config = await this.loadSettings();
    const credentials = await this.loadCredentials();
    return { config, ...credentials };
  }

  /**
   * 旧版本会把 disableCopilotChat 写入 settings.json 并设置 chat.disableAIFeatures=true。
   * 读取并清理该字段，返回旧版本是否曾禁用 Copilot Chat，供启动时恢复系统设置。
   */
  async consumeLegacyCopilotChatPreference(): Promise<boolean> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.settingsPath, this.log);
    if (result.status === "ok" && result.value && typeof result.value === "object") {
      const legacy = result.value as { disableCopilotChat?: unknown };
      if ("disableCopilotChat" in legacy) {
        const disabled = legacy.disableCopilotChat === true;
        try {
          await atomicWriteJson(this.settingsPath, {
            schemaVersion: CONFIG_SCHEMA_VERSION,
            ...normalizeConfig(result.value),
          });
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

  async save(input: SaveConfigInput): Promise<LoadedConfig> {
    const preset = resolveProviderPreset(input.provider);
    const config: AgentConfig = {
      provider: preset.id,
      baseUrl: String(input.baseUrl ?? "").trim() || preset.defaultBaseUrl || DEFAULT_CONFIG.baseUrl,
      model: String(input.model ?? "").trim() || preset.defaultModel || DEFAULT_CONFIG.model,
      searchProvider: input.searchProvider === "off" ? "off" : "deepseek",
      supportsVision:
        typeof input.supportsVision === "boolean"
          ? input.supportsVision
          : preset.defaultSupportsVision,
      contextWindow: normalizeContextWindow(input.contextWindow ?? preset.defaultContextWindow),
    };
    await atomicWriteJson(this.settingsPath, {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      ...config,
    });

    const existing = await this.loadCredentials();
    const apiKey =
      typeof input.apiKey === "string" && input.apiKey.trim()
        ? input.apiKey.trim()
        : existing.apiKey;
    const searchApiKey =
      typeof input.searchApiKey === "string" && input.searchApiKey.trim()
        ? input.searchApiKey.trim()
        : existing.searchApiKey;
    if (apiKey || searchApiKey) {
      await atomicWriteJson(
        this.credentialsPath,
        {
          schemaVersion: CREDENTIALS_SCHEMA_VERSION,
          ...(apiKey ? { apiKey } : {}),
          ...(searchApiKey ? { searchApiKey } : {}),
        },
        0o600,
      );
    }
    return { config, ...(apiKey ? { apiKey } : {}), ...(searchApiKey ? { searchApiKey } : {}) };
  }

  private async loadSettings(): Promise<AgentConfig> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.settingsPath, this.log);
    if (result.status === "ok") {
      return normalizeConfig(result.value);
    }
    if (result.status === "missing") {
      const legacy = this.context.globalState.get<Partial<AgentConfig>>(CONFIG_KEY);
      if (legacy !== undefined) {
        const config = normalizeConfig(legacy);
        try {
          await atomicWriteJson(this.settingsPath, {
            schemaVersion: CONFIG_SCHEMA_VERSION,
            ...config,
          });
          await this.context.globalState.update(CONFIG_KEY, undefined);
          this.log("[storage] 已将 globalState 配置迁移到 settings.json");
        } catch (error) {
          this.log(
            `[storage] 迁移 settings.json 失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return config;
      }
    }
    return normalizeConfig(undefined);
  }

  private async loadCredentials(): Promise<{ apiKey?: string; searchApiKey?: string }> {
    const result = await readJsonWithRetry<StoredCredentials>(this.credentialsPath, this.log);
    if (result.status === "ok") {
      return normalizeCredentials(result.value);
    }
    if (result.status === "error") {
      return {};
    }
    // credentials.json 不存在：尝试从 SecretStorage 一次性迁移
    const [apiKey, searchApiKey] = await Promise.all([
      this.context.secrets.get(API_KEY_SECRET),
      this.context.secrets.get(SEARCH_API_KEY_SECRET),
    ]);
    const normalized = normalizeCredentials({
      apiKey: apiKey ?? undefined,
      searchApiKey: searchApiKey ?? undefined,
    });
    if (!normalized.apiKey && !normalized.searchApiKey) {
      return {};
    }
    try {
      await atomicWriteJson(
        this.credentialsPath,
        {
          schemaVersion: CREDENTIALS_SCHEMA_VERSION,
          ...(normalized.apiKey ? { apiKey: normalized.apiKey } : {}),
          ...(normalized.searchApiKey ? { searchApiKey: normalized.searchApiKey } : {}),
        },
        0o600,
      );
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
}
