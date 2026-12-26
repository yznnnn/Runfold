import { PROVIDER_PRESETS } from "./providers.ts";
import type { ProviderPreset } from "./types.ts";

export type {
  AuthMode,
  BalanceProviderId,
  ModelMetadata,
  ModelsApiId,
  OpenAICompatOptions,
  ProtocolId,
  ProviderPreset,
  QuotaProviderId,
} from "./types.ts";
export { MODEL_CATALOG } from "./models.ts";
export { PROVIDER_PRESETS } from "./providers.ts";
export { buildModelParamFields, normalizeModelParams } from "./params.ts";
export type { ModelParamField, ModelParamOption } from "./params.ts";

export const DEFAULT_PROVIDER_ID = "mock";

export function listProviderPresets(): readonly ProviderPreset[] {
  return PROVIDER_PRESETS;
}

export function findProviderPreset(id: string | undefined): ProviderPreset | undefined {
  if (!id) {
    return undefined;
  }
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

/** 未知或缺失的预设 id 回退到默认预设（mock），保持配置读取的兜底语义 */
export function resolveProviderPreset(id: string | undefined): ProviderPreset {
  return findProviderPreset(id) ?? PROVIDER_PRESETS.find((preset) => preset.id === DEFAULT_PROVIDER_ID)!;
}
