import type * as vscode from "vscode";
import {
  buildModelParamFields,
  fetchProviderModels,
  findProviderPreset,
  listProviderPresets,
  type ModelMetadata,
  type ProtocolId,
  type ProviderPreset,
} from "@native-agent/llm";
import type { ModelOptionInfo, ProviderPresetInfo } from "@native-agent/protocol";
import type { ConfigStore } from "../config-store";
import type { SiwcAuthService } from "../siwc-auth-service";

export interface ModelCatalogServiceOptions {
  configStore: ConfigStore;
  siwcAuthService: SiwcAuthService;
  output: vscode.OutputChannel;
  modelFetch?: typeof fetch;
  postProviders(providers: readonly ProviderPresetInfo[]): void;
}

/**
 * 模型目录服务：负责厂商预设的参数能力装饰、动态模型列表缓存与拉取，
 * 以及 ChatGPT 订阅账号模型列表缓存（登录状态本身由 SiwcService 负责）。
 */
export class ModelCatalogService {
  /** 按厂商 id 缓存的动态模型列表（GET /models），与静态目录合并后用于设置界面 */
  private readonly providerModels = new Map<string, ModelMetadata[]>();
  private readonly providerModelsSeq = new Map<string, number>();
  private siwcModels: ModelMetadata[] = [];
  private siwcModelsLoading?: Promise<boolean>;

  constructor(private readonly options: ModelCatalogServiceOptions) {}

  /** 设置界面读取厂商预设时顺带异步刷新已配置来源的模型列表 */
  getProviders(): readonly ProviderPresetInfo[] {
    void this.refreshConfiguredProviderModels().catch(() => undefined);
    return this.buildProviderPresets();
  }

  buildProviderPresets(): readonly ProviderPresetInfo[] {
    return listProviderPresets().map((preset) => {
      const dynamicModels = this.providerModels.get(preset.id);
      const models =
        dynamicModels && dynamicModels.length > 0
          ? [
              ...dynamicModels,
              ...preset.models.filter(
                (model) => !dynamicModels.some((dynamic) => dynamic.id === model.id),
              ),
            ]
          : [...preset.models];
      return {
        ...preset,
        models: models.map((model) => this.decorateModel(preset.id, preset.protocol, model)),
      };
    });
  }

  modelsForProviderPreset(preset: ProviderPreset): ModelMetadata[] {
    const dynamicModels =
      preset.auth === "siwc" ? this.siwcModels : (this.providerModels.get(preset.id) ?? []);
    if (dynamicModels.length === 0) {
      return [...preset.models];
    }
    const seen = new Set(dynamicModels.map((model) => model.id));
    return [...dynamicModels, ...preset.models.filter((model) => !seen.has(model.id))];
  }

  getSiwcModels(): readonly ModelMetadata[] {
    return this.siwcModels;
  }

  clearSiwcModels(): void {
    this.siwcModels = [];
  }

  decorateSiwcModel(model: ModelMetadata): ModelOptionInfo {
    return this.decorateModel("openai-siwc", "openai-responses", model);
  }

  async refreshConfiguredProviderModels(): Promise<void> {
    const entries = await this.options.configStore.loadResolvedSources();
    const seen = new Set<string>();
    for (const entry of entries) {
      const preset = findProviderPreset(entry.provider);
      if (!preset?.modelsApi || preset.auth === "siwc" || !entry.apiKey) {
        continue;
      }
      if (seen.has(preset.id)) {
        continue;
      }
      seen.add(preset.id);
      void this.refreshProviderModels(preset.id, entry.baseUrl, entry.apiKey);
    }
  }

  /** 拉取厂商动态模型列表并推送到设置界面；未配置 API Key 或预设无列表接口时跳过 */
  async refreshProviderModels(
    provider: string,
    baseUrl: string,
    apiKey: string | undefined,
  ): Promise<void> {
    const preset = findProviderPreset(provider);
    if (!preset?.modelsApi || preset.auth === "siwc") {
      return;
    }
    const key = apiKey?.trim();
    if (!key) {
      return;
    }
    const providerId = preset.id;
    const seq = (this.providerModelsSeq.get(providerId) ?? 0) + 1;
    this.providerModelsSeq.set(providerId, seq);
    try {
      const models = await fetchProviderModels(
        { provider: preset.id, baseUrl },
        key,
        this.options.modelFetch ? { fetchImpl: this.options.modelFetch } : undefined,
      );
      if (this.providerModelsSeq.get(providerId) !== seq) {
        return;
      }
      this.providerModels.set(providerId, models);
      this.options.output.appendLine(
        `[models] 已获取 ${preset.label} 模型列表 ${models.length} 个${models.length > 0 ? `：${models.map((model) => model.id).join(", ")}` : ""}`,
      );
      this.options.postProviders(this.buildProviderPresets());
    } catch (error) {
      this.options.output.appendLine(
        `[models] 获取 ${preset.label} 模型列表失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** 拉取当前 ChatGPT 账号可用模型列表并缓存；成功返回 true（状态推送由 SiwcService 负责） */
  refreshSiwcModels(): Promise<boolean> {
    if (this.siwcModelsLoading) {
      return this.siwcModelsLoading;
    }
    const task = (async (): Promise<boolean> => {
      try {
        const { config } = await this.options.configStore.load();
        const baseUrl = config.provider === "openai-siwc" ? config.baseUrl : "";
        const models = await this.options.siwcAuthService.listModels(baseUrl);
        this.siwcModels = models;
        this.options.output.appendLine(
          `[siwc] 已获取可用模型 ${models.length} 个${models.length > 0 ? `：${models.map((model) => model.id).join(", ")}` : ""}`,
        );
        return true;
      } catch (error) {
        this.options.output.appendLine(
          `[siwc] 获取模型列表失败：${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
      }
    })().finally(() => {
      if (this.siwcModelsLoading === task) {
        this.siwcModelsLoading = undefined;
      }
    });
    this.siwcModelsLoading = task;
    return task;
  }

  /** 为模型附加该模型支持的可调参数定义（按协议与元数据生成） */
  private decorateModel(
    providerId: string,
    protocol: ProtocolId,
    model: ModelMetadata,
  ): ModelOptionInfo {
    return {
      ...model,
      paramFields: buildModelParamFields(providerId, protocol, model),
    };
  }
}
