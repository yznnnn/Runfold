import { resolveProviderPreset, type ModelMetadata, type ProviderPreset } from "../catalog/index.ts";
import { asRecord, positiveInt, requestProviderJson, trimBaseUrl } from "./http.ts";
import { ProviderApiError, type ProviderApiConfig, type ProviderApiOptions } from "./types.ts";

function deepSeekModelsUrl(baseUrl: string): string {
  // 模型目录接口位于域名根路径下，兼容 baseUrl 带 /v1 或指向 Anthropic 端点
  const base = trimBaseUrl(baseUrl).replace(/\/anthropic$/, "").replace(/\/v1$/, "");
  return `${base}/models`;
}

function miniMaxModelsUrl(baseUrl: string): string {
  // OpenAI 兼容基址通常自带 /v1，Anthropic 端点位于 /anthropic，模型目录统一在 /v1/models
  const trimmed = trimBaseUrl(baseUrl);
  if (/\/v1$/.test(trimmed)) {
    return `${trimmed}/models`;
  }
  const base = trimmed.replace(/\/anthropic$/, "");
  return `${base}/v1/models`;
}

function siwcModelsUrl(baseUrl: string): string {
  const trimmed = trimBaseUrl(baseUrl);
  return /\/v1$/.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1/models`;
}

function openRouterModelsUrl(baseUrl: string): string {
  const trimmed = trimBaseUrl(baseUrl);
  return /\/v1$/.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1/models`;
}

function localModelMap(preset: ProviderPreset): Map<string, ModelMetadata> {
  return new Map(preset.models.map((model) => [model.id, model]));
}

function normalizeDeepSeekModels(payload: unknown, preset: ProviderPreset): ModelMetadata[] {
  const root = asRecord(payload);
  if (!Array.isArray(root.data)) {
    throw new ProviderApiError("DeepSeek 模型列表响应格式异常：缺少 data 数组", "invalid_response");
  }
  const localById = localModelMap(preset);
  const models: ModelMetadata[] = [];
  const seen = new Set<string>();
  for (const item of root.data) {
    const record = asRecord(item);
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const local = localById.get(id);
    const inputModalities = Array.isArray(record.input_modalities)
      ? record.input_modalities.filter((value): value is string => typeof value === "string")
      : undefined;
    const effort = asRecord(record.effort);
    const reasoningEfforts = Array.isArray(effort.supported_levels)
      ? effort.supported_levels.filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        )
      : undefined;
    const defaultReasoningEffort =
      typeof effort.default_level === "string" && effort.default_level.trim()
        ? effort.default_level.trim()
        : undefined;
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined;
    const supportsVision = inputModalities
      ? inputModalities.includes("image")
      : (local?.supportsVision ?? false);
    const contextWindow =
      positiveInt(record.context_window) ?? local?.contextWindow ?? preset.defaultContextWindow;
    const maxOutputTokens = positiveInt(record.max_output_tokens) ?? local?.maxOutputTokens;
    const reasoning = reasoningEfforts
      ? reasoningEfforts.length > 0
      : (local?.reasoning ?? false);
    models.push({
      id,
      ...(name ? { name } : local?.name ? { name: local.name } : {}),
      contextWindow,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      supportsVision,
      supportsTools: local?.supportsTools ?? false,
      reasoning,
      ...(reasoningEfforts && reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    });
  }
  return models;
}

function normalizeMiniMaxModels(payload: unknown, preset: ProviderPreset): ModelMetadata[] {
  const root = asRecord(payload);
  if (!Array.isArray(root.data)) {
    throw new ProviderApiError("MiniMax 模型列表响应格式异常：缺少 data 数组", "invalid_response");
  }
  const localById = localModelMap(preset);
  const models: ModelMetadata[] = [];
  const seen = new Set<string>();
  for (const item of root.data) {
    const record = asRecord(item);
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const local = localById.get(id);
    if (local) {
      models.push({ ...local });
      continue;
    }
    // /v1/models 只返回 id / created / owned_by，未知模型能力保守降级
    models.push({
      id,
      contextWindow: preset.defaultContextWindow,
      supportsVision: false,
      supportsTools: false,
      reasoning: false,
    });
  }
  return models;
}

function normalizeOpenRouterModels(payload: unknown, preset: ProviderPreset): ModelMetadata[] {
  const root = asRecord(payload);
  if (!Array.isArray(root.data)) {
    throw new ProviderApiError("OpenRouter 模型列表响应格式异常：缺少 data 数组", "invalid_response");
  }
  const localById = localModelMap(preset);
  const models: ModelMetadata[] = [];
  const seen = new Set<string>();
  for (const item of root.data) {
    const record = asRecord(item);
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const local = localById.get(id);
    const architecture = asRecord(record.architecture);
    const inputModalities = Array.isArray(architecture.input_modalities)
      ? architecture.input_modalities.filter((value): value is string => typeof value === "string")
      : undefined;
    const supportedParameters = Array.isArray(record.supported_parameters)
      ? record.supported_parameters.filter((value): value is string => typeof value === "string")
      : [];
    const topProvider = asRecord(record.top_provider);
    const name =
      typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined;
    const supportsVision = inputModalities
      ? inputModalities.includes("image")
      : (local?.supportsVision ?? false);
    const contextWindow =
      positiveInt(record.context_length) ??
      positiveInt(topProvider.context_length) ??
      local?.contextWindow ??
      preset.defaultContextWindow;
    const maxOutputTokens = positiveInt(topProvider.max_completion_tokens) ?? local?.maxOutputTokens;
    const reasoning =
      supportedParameters.includes("reasoning") ||
      supportedParameters.includes("include_reasoning") ||
      (local?.reasoning ?? false);
    models.push({
      id,
      ...(name ? { name } : local?.name ? { name: local.name } : {}),
      contextWindow,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      supportsVision,
      supportsTools: supportedParameters.includes("tools") || (local?.supportsTools ?? false),
      reasoning,
    });
  }
  return models;
}

function readReasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const efforts: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      efforts.push(item.trim());
    } else if (item && typeof item === "object") {
      const effort = (item as Record<string, unknown>).effort;
      if (typeof effort === "string" && effort.trim()) {
        efforts.push(effort.trim());
      }
    }
  }
  const unique = [...new Set(efforts)];
  return unique.length > 0 ? unique : undefined;
}

/**
 * SIWC 模型目录：GET /v1/models 返回 models[]，取 slug / display_name 与能力元数据。
 * 返回该账号下全部模型（含 visibility=hide 的遗留/内部模型），构建上下文窗口、视觉、
 * 推理档位等能力字段并优先采用上游返回值。
 */
function normalizeSiwcModels(payload: unknown, preset: ProviderPreset): ModelMetadata[] {
  const root = asRecord(payload);
  if (!Array.isArray(root.models)) {
    throw new ProviderApiError("ChatGPT 模型列表响应格式异常：缺少 models 数组", "invalid_response");
  }
  const localById = localModelMap(preset);
  const models: ModelMetadata[] = [];
  const seen = new Set<string>();
  for (const item of root.models) {
    const record = asRecord(item);
    const id = typeof record.slug === "string" ? record.slug.trim() : "";
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const local = localById.get(id);
    const displayName =
      typeof record.display_name === "string" && record.display_name.trim()
        ? record.display_name.trim()
        : undefined;
    const inputModalities = Array.isArray(record.input_modalities)
      ? record.input_modalities.filter((value): value is string => typeof value === "string")
      : undefined;
    const reasoningEfforts = readReasoningEfforts(record.supported_reasoning_levels);
    const defaultReasoningEffort =
      typeof record.default_reasoning_level === "string" && record.default_reasoning_level.trim()
        ? record.default_reasoning_level.trim()
        : undefined;
    const verbosityLevels = record.support_verbosity === true ? ["low", "medium", "high"] : undefined;
    const defaultVerbosity =
      typeof record.default_verbosity === "string" && record.default_verbosity.trim()
        ? record.default_verbosity.trim()
        : undefined;
    const serviceTiers = Array.isArray(record.service_tiers)
      ? record.service_tiers
          .map((item) => asRecord(item))
          .map((item) => ({
            id: typeof item.id === "string" ? item.id.trim() : "",
            ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
            ...(typeof item.description === "string" && item.description.trim()
              ? { description: item.description.trim() }
              : {}),
          }))
          .filter((item) => item.id.length > 0)
      : undefined;
    const contextWindow =
      positiveInt(record.context_window) ?? local?.contextWindow ?? preset.defaultContextWindow;
    const maxOutputTokens = positiveInt(record.max_output_tokens) ?? local?.maxOutputTokens;
    const supportsVision = inputModalities
      ? inputModalities.includes("image")
      : (local?.supportsVision ?? preset.defaultSupportsVision);
    const reasoning = reasoningEfforts ? true : (local?.reasoning ?? false);
    models.push({
      id,
      ...(displayName ? { name: displayName } : local?.name ? { name: local.name } : {}),
      contextWindow,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      supportsVision,
      supportsTools: local?.supportsTools ?? true,
      reasoning,
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(verbosityLevels ? { verbosityLevels } : {}),
      ...(defaultVerbosity ? { defaultVerbosity } : {}),
      ...(serviceTiers && serviceTiers.length > 0 ? { serviceTiers } : {}),
      defaultServiceTier:
        typeof record.default_service_tier === "string" ? record.default_service_tier : null,
    });
  }
  return models;
}

/**
 * 按预设声明的 modelsApi 获取上游模型目录并归一化为 ModelMetadata。
 * DeepSeek 返回完整能力元数据；MiniMax 仅返回模型 id，能力与本地目录合并。
 */
export async function fetchProviderModels(
  config: ProviderApiConfig,
  apiKey: string | undefined,
  options?: ProviderApiOptions,
): Promise<ModelMetadata[]> {
  const preset = resolveProviderPreset(config.provider);
  if (!preset.modelsApi) {
    throw new ProviderApiError(`模型来源「${preset.label}」未提供模型列表接口`, "unsupported");
  }
  const key = apiKey?.trim();
  if (!key) {
    throw new ProviderApiError("缺少 API Key，无法获取模型列表", "missing_api_key");
  }
  const baseUrl = config.baseUrl.trim() || preset.defaultBaseUrl;
  if (preset.modelsApi === "deepseek") {
    const payload = await requestProviderJson(deepSeekModelsUrl(baseUrl), key, options);
    return normalizeDeepSeekModels(payload, preset);
  }
  if (preset.modelsApi === "minimax") {
    const payload = await requestProviderJson(miniMaxModelsUrl(baseUrl), key, options);
    return normalizeMiniMaxModels(payload, preset);
  }
  if (preset.modelsApi === "siwc") {
    const payload = await requestProviderJson(siwcModelsUrl(baseUrl), key, options);
    return normalizeSiwcModels(payload, preset);
  }
  if (preset.modelsApi === "openrouter") {
    const payload = await requestProviderJson(openRouterModelsUrl(baseUrl), key, options);
    return normalizeOpenRouterModels(payload, preset);
  }
  throw new ProviderApiError(`模型来源「${preset.label}」未提供模型列表接口`, "unsupported");
}
