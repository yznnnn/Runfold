import { useState } from "react";
import { Copy, Pencil, Plus, Trash2 } from "lucide-react";
import type { ModelParams, SearchProviderId } from "@native-agent/agent-core";
import type {
  ModelSourceInfo,
  ProviderPresetInfo,
  PublicConfig,
  SiwcStatusInfo,
} from "@native-agent/protocol";
import { ProviderIcon } from "./ProviderIcon";

export interface SearchDraft {
  searchProvider: SearchProviderId;
  searchApiKey: string;
}

const PARAM_SUMMARY_LABELS: Record<string, string> = {
  reasoningEffort: "推理",
  temperature: "温度",
  topP: "Top P",
  maxOutputTokens: "输出",
  verbosity: "详略",
  serviceTier: "服务等级",
  thinkingBudgetTokens: "思考预算",
};

function formatParamSummary(params: ModelParams | undefined): string {
  if (!params) {
    return "";
  }
  return Object.entries(params)
    .filter(([key, value]) => {
      if (value === "" || value === undefined || value === null) {
        return false;
      }
      return !(key === "thinkingBudgetTokens" && Number(value) === 0);
    })
    .map(([key, value]) => `${PARAM_SUMMARY_LABELS[key] ?? key} ${value}`)
    .join(" · ");
}

export function SettingsPanel({
  sources,
  providers,
  config,
  siwc,
  searchDraft,
  onAddSource,
  onEditSource,
  onDuplicateSource,
  onDeleteSource,
  onSearchChange,
  onSaveSearch,
}: {
  sources: readonly ModelSourceInfo[];
  providers: readonly ProviderPresetInfo[];
  config: PublicConfig | null;
  siwc: SiwcStatusInfo | null;
  searchDraft: SearchDraft;
  onAddSource: () => void;
  onEditSource: (source: ModelSourceInfo) => void;
  onDuplicateSource: (id: string) => void;
  onDeleteSource: (id: string) => void;
  onSearchChange: (patch: Partial<SearchDraft>) => void;
  onSaveSearch: () => void;
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const providerLabel = (id: string) => providers.find((item) => item.id === id)?.label ?? id;

  return (
    <div className="settings-panel">
      <div className="settings-title-row">
        <div className="settings-title">模型配置</div>
        <button className="icon-button" title="添加模型配置" aria-label="添加模型配置" onClick={onAddSource}>
          <Plus size={15} />
        </button>
      </div>
      <div className="source-list">
        {sources.map((source) => {
          const isSiwc = providers.find((item) => item.id === source.provider)?.auth === "siwc";
          const confirming = confirmDeleteId === source.id;
          const keyText = isSiwc
            ? siwc?.loggedIn
              ? `ChatGPT 已登录${siwc.email ? `：${siwc.email}` : ""}`
              : "需要登录 ChatGPT 订阅"
            : source.hasApiKey
              ? "API Key 已保存"
              : "未配置 API Key";
          return (
            <div key={source.id} className="source-card">
              <div className="source-card-body">
                <div className="source-card-head">
                  <ProviderIcon providerId={source.provider} size={15} />
                  <span className="source-card-name">{source.name}</span>
                </div>
                <div className="source-card-model" title="该配置对应的模型（编辑卡片可修改）">
                  {source.model}
                </div>
                {formatParamSummary(source.params) && (
                  <div className="source-card-params" title={formatParamSummary(source.params)}>
                    {formatParamSummary(source.params)}
                  </div>
                )}
                {source.quota && (
                  <div className="source-card-quota" title="剩余额度">
                    {source.quota}
                  </div>
                )}
                <div className="source-card-meta" title={source.baseUrl}>
                  {providerLabel(source.provider)} · {source.baseUrl}
                </div>
                <div className="source-card-meta">{keyText}</div>
              </div>
              <div className="source-card-actions">
                <button
                  className="icon-button"
                  title="复制来源"
                  onClick={(event) => {
                    event.stopPropagation();
                    setConfirmDeleteId(null);
                    onDuplicateSource(source.id);
                  }}
                >
                  <Copy size={14} />
                </button>
                <button
                  className="icon-button"
                  title="编辑"
                  onClick={(event) => {
                    event.stopPropagation();
                    setConfirmDeleteId(null);
                    onEditSource(source);
                  }}
                >
                  <Pencil size={14} />
                </button>
                {confirming ? (
                  <button
                    className="source-confirm-delete"
                    onClick={(event) => {
                      event.stopPropagation();
                      setConfirmDeleteId(null);
                      onDeleteSource(source.id);
                    }}
                  >
                    确认删除
                  </button>
                ) : (
                  <button
                    className="icon-button"
                    title={sources.length <= 1 ? "至少保留一个来源" : "删除"}
                    disabled={sources.length <= 1}
                    onClick={(event) => {
                      event.stopPropagation();
                      setConfirmDeleteId(source.id);
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="settings-divider" />
      <div className="settings-title">联网搜索</div>
      <label className="field">
        <span>搜索服务</span>
        <select
          value={searchDraft.searchProvider}
          onChange={(event) =>
            onSearchChange({ searchProvider: event.target.value as SearchProviderId })
          }
        >
          <option value="deepseek">DeepSeek Search API</option>
          <option value="off">关闭</option>
        </select>
      </label>
      {searchDraft.searchProvider !== "off" && (
        <label className="field">
          <span>搜索 API Key（可选）</span>
          <input
            type="password"
            value={searchDraft.searchApiKey}
            onChange={(event) => onSearchChange({ searchApiKey: event.target.value })}
            placeholder={
              config?.hasSearchApiKey
                ? "已保存，留空保持不变"
                : "留空则复用当前来源的模型 API Key"
            }
            spellCheck={false}
          />
        </label>
      )}
      <div className="settings-actions">
        <button className="btn primary" onClick={onSaveSearch}>
          保存搜索设置
        </button>
      </div>
      <div className="settings-hint">
        每条模型配置包含连接参数、模型以及该模型支持的全部可调参数（推理强度、温度、Top P、最大输出、详略程度、服务等级、思考预算等，按模型能力展示），是唯一事实来源；
        对话输入框右下角的选择器只是这些配置卡片的投影，只负责切换当前使用的模型，参数只能在这里调整。
        要使用同厂商的另一个模型或不同参数组合，可复制卡片后修改。模型的视觉与上下文窗口能力按上游元数据自动带出，参数预填厂商推荐默认值。
        DeepSeek 与 MiniMax 会按各配置已保存的 API Key 自动拉取上游模型列表作为模型建议。
        「ChatGPT 订阅（SIWC）」使用全局 OAuth 登录，多张卡片共享同一账号，模型与参数能力随账号动态拉取。
        联网搜索为全局设置，搜索 API Key 留空时复用当前配置的模型 API Key；搜索词与抓取的网页地址会发送给该服务。
      </div>
    </div>
  );
}
