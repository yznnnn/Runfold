import type { ModelClient, ModelClientConfig } from "./contract.ts";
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
  /** 可选：自定义 fetch 实现（如经代理转发） */
  fetch?: typeof fetch;
}

function resolveCredential(credential?: string | ModelCredential): ModelCredential {
  if (typeof credential === "string") {
    return credential ? { apiKey: credential } : {};
  }
  return credential ?? {};
}

export function createModelClient(
  config: ModelClientConfig,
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
    return new AnthropicModelClient({
      baseUrl,
      apiKey: resolved.apiKey,
      model,
      ...(config.params ? { params: config.params } : {}),
      debug,
      ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
    });
  }
  if (preset.protocol === "openai-responses") {
    return new ResponsesModelClient({
      baseUrl,
      model,
      apiKey: resolved.apiKey,
      tokenProvider: resolved.tokenProvider,
      ...(config.params ? { params: config.params } : {}),
      debug,
      ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
    });
  }
  return new OpenAICompatibleModelClient({
    baseUrl,
    apiKey: resolved.apiKey,
    model,
    compat: preset.compat,
    ...(config.params ? { params: config.params } : {}),
    debug,
    ...(resolved.fetch ? { fetch: resolved.fetch } : {}),
  });
}

export { AnthropicModelClient, MockModelClient, OpenAICompatibleModelClient, ResponsesModelClient };
export { describeResponsesError } from "./adapters/responses.ts";
export type { ResponsesModelOptions } from "./adapters/responses.ts";
export type {
  ImageAttachment,
  JsonSchema,
  ModelClient,
  ModelClientConfig,
  ModelMessage,
  ModelParamKey,
  ModelParams,
  ModelParamValue,
  ModelRequestOptions,
  ModelResponse,
  TokenUsage,
  ToolCall,
  ToolSpec,
} from "./contract.ts";
export {
  DEFAULT_PROVIDER_ID,
  MODEL_CATALOG,
  PROVIDER_PRESETS,
  buildModelParamFields,
  findProviderPreset,
  listProviderPresets,
  normalizeModelParams,
  resolveProviderPreset,
} from "./catalog/index.ts";
export type { ModelParamField, ModelParamOption } from "./catalog/index.ts";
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
export { createProxyFetch } from "./shared/proxy.ts";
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
  normalizeSiwcStoreData,
  startCallbackServer,
  verifyIdToken,
} from "./auth/siwc/index.ts";
export type {
  SiwcAuthErrorCode,
  SiwcAuthManagerOptions,
  SiwcCallbackResult,
  SiwcCallbackServer,
  SiwcCredentialRecord,
  SiwcCredentialStorage,
  SiwcLoginOptions,
  SiwcRegistration,
  SiwcStatus,
  SiwcStoreData,
} from "./auth/siwc/index.ts";
