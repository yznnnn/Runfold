import type { AgentConfig, ModelClient } from "@native-agent/agent-core";
import { resolveProviderPreset } from "./catalog/index.ts";
import { AnthropicModelClient } from "./adapters/anthropic.ts";
import { MockModelClient } from "./adapters/mock.ts";
import { OpenAICompatibleModelClient } from "./adapters/openai.ts";
import { ResponsesModelClient } from "./adapters/responses.ts";

/** 模型鉴权凭据：静态 API Key 或动态访问令牌提供者（SIWC OAuth） */
export interface ModelCredential {
  apiKey?: string;
  /** 动态获取访问令牌的回调；SIWC 预设下优先于 apiKey */
  tokenProvider?: () => Promise<string>;
}

function resolveCredential(credential?: string | ModelCredential): ModelCredential {
  if (typeof credential === "string") {
    return credential ? { apiKey: credential } : {};
  }
  return credential ?? {};
}

export function createModelClient(
  config: AgentConfig,
  credential?: string | ModelCredential,
  debug?: (line: string) => void,
): ModelClient {
  const preset = resolveProviderPreset(config.provider);
  const baseUrl = config.baseUrl.trim() || preset.defaultBaseUrl;
  const model = config.model.trim() || preset.defaultModel;
  const resolved = resolveCredential(credential);
  if (preset.protocol === "mock") {
    return new MockModelClient();
  }
  if (preset.protocol === "anthropic") {
    return new AnthropicModelClient({ baseUrl, apiKey: resolved.apiKey, model, debug });
  }
  if (preset.protocol === "openai-responses") {
    return new ResponsesModelClient({
      baseUrl,
      model,
      apiKey: resolved.apiKey,
      tokenProvider: resolved.tokenProvider,
      debug,
    });
  }
  return new OpenAICompatibleModelClient({
    baseUrl,
    apiKey: resolved.apiKey,
    model,
    compat: preset.compat,
    debug,
  });
}

export { AnthropicModelClient, MockModelClient, OpenAICompatibleModelClient, ResponsesModelClient };
export { describeResponsesError } from "./adapters/responses.ts";
export type { ResponsesModelOptions } from "./adapters/responses.ts";
export type { ModelClient, ModelRequestOptions, ModelResponse } from "@native-agent/agent-core";
export {
  DEFAULT_PROVIDER_ID,
  MODEL_CATALOG,
  PROVIDER_PRESETS,
  findProviderPreset,
  listProviderPresets,
  resolveProviderPreset,
} from "./catalog/index.ts";
export type {
  AuthMode,
  BalanceProviderId,
  ModelMetadata,
  ModelsApiId,
  OpenAICompatOptions,
  ProtocolId,
  ProviderPreset,
  QuotaProviderId,
} from "./catalog/index.ts";
export { ProviderApiError, fetchProviderModels, fetchProviderQuota } from "./provider-api/index.ts";
export type {
  ProviderApiConfig,
  ProviderApiErrorCode,
  ProviderApiOptions,
  QuotaSnapshot,
  QuotaWindow,
  QuotaWindowId,
  QuotaWindowStatus,
} from "./provider-api/index.ts";
export {
  SIWC_ISSUER,
  SIWC_PLAN_SCOPE,
  SiwcAuthError,
  SiwcAuthManager,
  SiwcCredentialStore,
  startCallbackServer,
  verifyIdToken,
} from "./auth/siwc/index.ts";
export type {
  SiwcAuthErrorCode,
  SiwcAuthManagerOptions,
  SiwcCallbackResult,
  SiwcCallbackServer,
  SiwcCredentialRecord,
  SiwcLoginOptions,
  SiwcRegistration,
  SiwcStatus,
  SiwcStoreData,
} from "./auth/siwc/index.ts";
