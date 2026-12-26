import type * as vscode from "vscode";
import { fetchProviderQuota, findProviderPreset } from "@native-agent/llm";
import type { ModelSourceInfo } from "@native-agent/protocol";
import { fetchProviderBalance } from "../balance";
import type { ConfigStore } from "../config-store";
import { formatQuotaSnapshot, formatSourceBalance } from "../source-quota";

export interface QuotaServiceOptions {
  configStore: ConfigStore;
  output: vscode.OutputChannel;
  modelFetch?: typeof fetch;
}

/** 模型来源额度服务：查询并缓存各来源剩余额度/余额摘要（订阅额度或账户余额） */
export class QuotaService {
  /** 按来源 id 缓存的剩余额度摘要 */
  private readonly sourceQuotas = new Map<string, string>();
  private seq = 0;

  constructor(private readonly options: QuotaServiceOptions) {}

  /** 把缓存的额度摘要附加到来源列表投影上 */
  attach(sources: readonly ModelSourceInfo[]): ModelSourceInfo[] {
    return sources.map((source) => {
      const quota = this.sourceQuotas.get(source.id);
      return quota ? { ...source, quota } : { ...source };
    });
  }

  /**
   * 查询各来源剩余额度/余额并更新缓存；
   * 返回附带最新摘要的来源列表，期间有更新的刷新请求时返回 undefined。
   */
  async refresh(): Promise<ModelSourceInfo[] | undefined> {
    const { configStore, output, modelFetch } = this.options;
    const seq = ++this.seq;
    try {
      const entries = await configStore.loadResolvedSources();
      const next = new Map<string, string>();
      await Promise.all(
        entries.map(async (entry) => {
          const preset = findProviderPreset(entry.provider);
          if (!preset || !entry.apiKey) {
            return;
          }
          try {
            if (preset.quota) {
              const snapshot = await fetchProviderQuota(
                { provider: preset.id, baseUrl: entry.baseUrl },
                entry.apiKey,
                modelFetch ? { fetchImpl: modelFetch } : undefined,
              );
              const text = formatQuotaSnapshot(snapshot);
              if (text) {
                next.set(entry.id, text);
              }
            } else if (preset.balance) {
              const balance = await fetchProviderBalance(
                { provider: preset.id, baseUrl: entry.baseUrl },
                entry.apiKey,
                modelFetch,
              );
              if (balance) {
                next.set(entry.id, formatSourceBalance(balance));
              }
            }
          } catch (error) {
            output.appendLine(
              `[quota] 查询 ${preset.label} 剩余额度失败：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }),
      );
      if (seq !== this.seq) {
        return undefined;
      }
      this.sourceQuotas.clear();
      for (const [id, text] of next) {
        this.sourceQuotas.set(id, text);
      }
      const sources = await configStore.listSources();
      if (seq !== this.seq) {
        return undefined;
      }
      return this.attach(sources);
    } catch (error) {
      output.appendLine(
        `[quota] 刷新来源剩余额度失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
}
