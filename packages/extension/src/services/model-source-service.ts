import type * as vscode from "vscode";
import {
  buildModelParamFields,
  normalizeModelParams,
  resolveProviderPreset,
  type ModelMetadata,
} from "@native-agent/llm";
import type {
  ModelSourceInfo,
  PublicConfig,
  SaveGlobalSettingsInput,
  SaveSourceInput,
} from "@native-agent/protocol";
import { toPublicConfig, type ConfigStore } from "../config-store";
import type { ModelCatalogService } from "./model-catalog-service";
import type { QuotaService } from "./quota-service";

export interface ModelSourceServiceOptions {
  configStore: ConfigStore;
  catalog: ModelCatalogService;
  quota: QuotaService;
  output: vscode.OutputChannel;
  /** 向设置界面与所有会话面板广播来源列表 */
  postSources(sources: readonly ModelSourceInfo[]): void;
  /** 向设置界面与所有会话面板广播当前激活配置 */
  postConfig(config: PublicConfig): void;
  notify(level: "info" | "error", message: string): void;
  /** 激活配置变化后的联动（如订阅模型补拉、能力快照刷新） */
  onActiveConfigChanged(config: PublicConfig): void;
}

/**
 * 模型来源服务：模型来源的增删改查与激活、全局联网搜索设置保存、
 * 来源/激活配置广播与额度刷新衔接；具体模型目录与额度查询分别委托给
 * ModelCatalogService 与 QuotaService。
 */
export class ModelSourceService {
  constructor(private readonly options: ModelSourceServiceOptions) {}

  /** 设置界面与模型选择器读取来源列表时触发异步额度刷新 */
  async getSources(): Promise<ModelSourceInfo[]> {
    const sources = await this.options.configStore.listSources();
    void this.refreshQuotas();
    return this.options.quota.attach(sources);
  }

  /** 单轮运行结束后刷新各来源剩余额度 */
  async refreshQuotas(): Promise<void> {
    const sources = await this.options.quota.refresh();
    if (sources) {
      this.options.postSources(sources);
    }
  }

  async saveSource(input: SaveSourceInput): Promise<void> {
    try {
      const sources = await this.options.configStore.listSources();
      const existing = input.id ? sources.find((item) => item.id === input.id) : undefined;
      const preset = resolveProviderPreset(input.provider);
      const providerChanged = Boolean(existing && existing.provider !== preset.id);
      const model =
        input.model?.trim() ||
        (existing && !providerChanged ? existing.model : preset.defaultModel || "gpt-4o-mini");
      const modelMeta =
        this.options.catalog.modelsForProviderPreset(preset).find((item) => item.id === model) ??
        ({
          id: model,
          contextWindow:
            existing && !providerChanged ? existing.contextWindow : preset.defaultContextWindow,
          supportsVision:
            existing && !providerChanged ? existing.supportsVision : preset.defaultSupportsVision,
        } as ModelMetadata);
      const supportsVision = modelMeta.supportsVision;
      const contextWindow = modelMeta.contextWindow;
      const paramFields = buildModelParamFields(preset.id, preset.protocol, modelMeta);
      const params = normalizeModelParams(paramFields, input.params);
      const saved = await this.options.configStore.saveSource({
        ...input,
        model,
        supportsVision,
        contextWindow,
        params,
      });
      this.options.output.appendLine(
        `[config] 已保存模型来源：${saved.source.name}（${saved.source.provider}/${saved.source.model}，视觉=${saved.source.supportsVision}，上下文=${saved.source.contextWindow}）`,
      );
      await this.broadcastSources();
      if (saved.source.active) {
        await this.broadcastActiveConfig();
      }
      void this.options.catalog.refreshProviderModels(
        saved.source.provider,
        saved.source.baseUrl,
        saved.apiKey,
      );
      this.options.notify(
        "info",
        input.id ? `来源已保存：${saved.source.name}` : `已添加来源并设为当前：${saved.source.name}`,
      );
    } catch (error) {
      this.reportConfigError("保存来源失败", error);
    }
  }

  async activateSource(id: string): Promise<void> {
    try {
      await this.options.configStore.activateSource(id);
      const source = (await this.options.configStore.listSources()).find((item) => item.id === id);
      await this.broadcastSources();
      await this.broadcastActiveConfig();
      const { config, apiKey } = await this.options.configStore.load();
      void this.options.catalog.refreshProviderModels(config.provider, config.baseUrl, apiKey);
      this.options.notify("info", `已切换到来源：${source?.name ?? id}`);
    } catch (error) {
      this.reportConfigError("切换来源失败", error);
    }
  }

  async duplicateSource(id: string): Promise<void> {
    try {
      const duplicated = await this.options.configStore.duplicateSource(id);
      this.options.output.appendLine(`[config] 已复制模型来源：${duplicated.name}`);
      await this.broadcastSources();
      this.options.notify(
        "info",
        `已复制来源：${duplicated.name}，可编辑卡片修改模型，在对话框选择器中使用`,
      );
    } catch (error) {
      this.reportConfigError("复制来源失败", error);
    }
  }

  async deleteSource(id: string): Promise<void> {
    try {
      await this.options.configStore.deleteSource(id);
      await this.broadcastSources();
      await this.broadcastActiveConfig();
      const loaded = await this.options.configStore.load();
      void this.options.catalog.refreshProviderModels(
        loaded.config.provider,
        loaded.config.baseUrl,
        loaded.apiKey,
      );
      this.options.notify("info", "已删除来源");
    } catch (error) {
      this.reportConfigError("删除来源失败", error);
    }
  }

  async saveGlobalSettings(input: SaveGlobalSettingsInput): Promise<void> {
    try {
      await this.options.configStore.saveGlobalSettings(input);
      await this.broadcastActiveConfig();
      this.options.notify("info", "搜索设置已保存");
    } catch (error) {
      this.reportConfigError("保存搜索设置失败", error);
    }
  }

  private async broadcastSources(): Promise<void> {
    const sources = await this.options.configStore.listSources();
    this.options.postSources(this.options.quota.attach(sources));
    void this.refreshQuotas();
  }

  private async broadcastActiveConfig(): Promise<void> {
    const { config, apiKey, searchApiKey } = await this.options.configStore.load();
    const publicConfig = toPublicConfig(config, apiKey, searchApiKey);
    this.options.postConfig(publicConfig);
    this.options.onActiveConfigChanged(publicConfig);
  }

  private reportConfigError(prefix: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.options.output.appendLine(`[config] ${prefix}：${message}`);
    this.options.notify("error", `${prefix}：${message}`);
  }
}
