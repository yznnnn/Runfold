import { useState } from "react";
import { Copy, Pencil, Plus, Trash2 } from "lucide-react";
import type {
  ModelSourceInfo,
  ProviderPresetInfo,
  SiwcStatusInfo,
} from "@runfold/protocol";
import { formatContextWindow, formatParamSummary, formatTokenCount } from "../format";
import { ProviderIcon } from "./ProviderIcon";

/** 模型来源列表：模型配置的唯一编辑入口，参数与连接信息都在来源卡片内调整 */
export function ModelSourcesPanel({
  sources,
  providers,
  siwc,
  readOnly = false,
  serverUrl = "",
  onAddSource,
  onEditSource,
  onDuplicateSource,
  onDeleteSource,
}: {
  readOnly?: boolean;
  serverUrl?: string;
  sources: readonly ModelSourceInfo[];
  providers: readonly ProviderPresetInfo[];
  siwc: SiwcStatusInfo | null;
  onAddSource: () => void;
  onEditSource: (source: ModelSourceInfo) => void;
  onDuplicateSource: (id: string) => void;
  onDeleteSource: (id: string) => void;
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const providerLabel = (id: string) => providers.find((item) => item.id === id)?.label ?? id;

  return (
    <div className="settings-panel">
      {readOnly && (
        <div className="instance-readonly-banner">
          客户端模式：共享配置由中心服务器统一管理{serverUrl ? `（${serverUrl}）` : ""}，当前为只读展示；如需独立配置请切换到本地模式。
        </div>
      )}
      <div className="settings-title-row">
        <div className="settings-title">模型配置</div>
        {!readOnly && (
          <button className="icon-button" title="添加模型配置" aria-label="添加模型配置" onClick={onAddSource}>
            <Plus size={15} />
          </button>
        )}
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
          const contextSummary = formatContextWindow(source.contextWindow);
          const paramsText = formatParamSummary(source.params);
          const summary = [paramsText, contextSummary ? `上下文 ${contextSummary}` : ""]
            .filter(Boolean)
            .join(" · ");
          const summaryTitle = [
            summary,
            contextSummary ? `${formatTokenCount(source.contextWindow)} tokens` : "",
          ]
            .filter(Boolean)
            .join(" · ");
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
                {summary && (
                  <div className="source-card-params" title={summaryTitle}>
                    {summary}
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
              {!readOnly && (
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
              )}
            </div>
          );
        })}
      </div>
      <details className="settings-notes">
        <summary>说明</summary>
        <div className="settings-hint">
          每条模型配置包含连接参数、模型以及该模型支持的全部可调参数（推理强度、温度、Top P、最大输出、详略程度、服务等级、思考预算等，按模型能力展示），是唯一事实来源；
          对话输入框右下角的选择器只是这些配置卡片的投影，只负责切换当前使用的模型，参数只能在这里调整。
          要使用同厂商的另一个模型或不同参数组合，可复制卡片后修改。模型的视觉与上下文窗口能力按上游元数据自动带出（上下文长度以「上下文 128K / 1M」形式展示在卡片上，不可手动修改），参数预填厂商推荐默认值。
          DeepSeek 与 MiniMax 会按各配置已保存的 API Key 自动拉取上游模型列表作为模型建议。
          「ChatGPT 订阅（SIWC）」使用全局 OAuth 登录，多张卡片共享同一账号，模型与参数能力随账号动态拉取。
        </div>
      </details>
    </div>
  );
}
