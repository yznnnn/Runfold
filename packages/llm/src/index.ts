import type { AgentConfig, ModelClient } from "@native-agent/agent-core";
import { resolveProviderPreset } from "./catalog/index.ts";
import { AnthropicModelClient } from "./adapters/anthropic.ts";
import { MockModelClient } from "./adapters/mock.ts";
import { OpenAICompatibleModelClient } from "./adapters/openai.ts";

export function createModelClient(
  config: AgentConfig,
  apiKey?: string,
  debug?: (line: string) => void,
): ModelClient {
  const preset = resolveProviderPreset(config.provider);
  const baseUrl = config.baseUrl.trim() || preset.defaultBaseUrl;
  const model = config.model.trim() || preset.defaultModel;
  if (preset.protocol === "mock") {
    return new MockModelClient();
  }
  if (preset.protocol === "anthropic") {
    return new AnthropicModelClient({ baseUrl, apiKey, model, debug });
  }
  return new OpenAICompatibleModelClient({
    baseUrl,
    apiKey,
    model,
    compat: preset.compat,
    debug,
  });
}

export { AnthropicModelClient, MockModelClient, OpenAICompatibleModelClient };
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
