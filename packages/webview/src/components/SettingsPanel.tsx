import { DEFAULT_CONTEXT_WINDOW, type AgentProvider, type SearchProviderId } from "@native-agent/agent-core";
import type {
  ModelOptionInfo,
  ProviderPresetInfo,
  PublicConfig,
  SiwcStatusInfo,
} from "@native-agent/protocol";

export interface DraftConfig {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  searchProvider: SearchProviderId;
  searchApiKey: string;
  supportsVision: boolean;
  contextWindow: string;
}

export function SettingsPanel({
  draft,
  config,
  providers,
  siwc,
  onChange,
  onSave,
  onSiwcLogin,
  onSiwcLogout,
  onOpenUrl,
}: {
  draft: DraftConfig;
  config: PublicConfig | null;
  providers: readonly ProviderPresetInfo[];
  siwc: SiwcStatusInfo | null;
  onChange: (patch: Partial<DraftConfig>) => void;
  onSave: () => void;
  onSiwcLogin: () => void;
  onSiwcLogout: () => void;
  onOpenUrl: (url: string) => void;
}) {
  const activePreset = providers.find((item) => item.id === draft.provider);
  const isSiwc = activePreset?.auth === "siwc";
  const modelById = new Map<string, ModelOptionInfo>();
  for (const model of activePreset?.models ?? []) {
    modelById.set(model.id, model);
  }
  if (isSiwc) {
    for (const model of siwc?.models ?? []) {
      if (!modelById.has(model.id)) {
        modelById.set(model.id, model);
      }
    }
  }
  const modelOptions = [...modelById.values()];
  const siwcPending = siwc?.pending === true;
  const siwcLoggedIn = siwc?.loggedIn === true;
  const planMissing = siwcLoggedIn && siwc?.planEnabled === false;

  return (
    <div className="settings-panel">
      <div className="settings-title">模型设置</div>
      <label className="field">
        <span>Provider</span>
        <select
          value={draft.provider}
          onChange={(event) => onChange({ provider: event.target.value as AgentProvider })}
        >
          {providers.length > 0 ? (
            providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
              </option>
            ))
          ) : (
            <option value={draft.provider}>{draft.provider}</option>
          )}
        </select>
      </label>
      <label className="field">
        <span>Base URL</span>
        <input
          value={draft.baseUrl}
          onChange={(event) => onChange({ baseUrl: event.target.value })}
          placeholder={activePreset?.defaultBaseUrl || "https://api.openai.com/v1"}
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>模型</span>
        <input
          value={draft.model}
          onChange={(event) => onChange({ model: event.target.value })}
          placeholder={activePreset?.defaultModel || "gpt-4o-mini"}
          list="model-suggestions"
          spellCheck={false}
        />
        {modelOptions.length > 0 && (
          <datalist id="model-suggestions">
            {modelOptions.map((model) => (
              <option key={model.id} value={model.id} label={model.name ?? model.id} />
            ))}
          </datalist>
        )}
      </label>
      <label className="checkbox-field" title="关闭后，对话中的图片不会发送给模型，而是以文本占位说明省略">
        <input
          type="checkbox"
          checked={draft.supportsVision}
          onChange={(event) => onChange({ supportsVision: event.target.checked })}
        />
        <span>支持图片输入（视觉）</span>
      </label>
      <label className="field">
        <span>上下文窗口（tokens）</span>
        <input
          type="number"
          min={1024}
          step={1024}
          value={draft.contextWindow}
          onChange={(event) => onChange({ contextWindow: event.target.value })}
          placeholder={String(DEFAULT_CONTEXT_WINDOW)}
          spellCheck={false}
        />
      </label>
      {isSiwc ? (
        <div className="siwc-box">
          <div className="siwc-head">
            <span>ChatGPT 订阅（SIWC）</span>
            {siwcLoggedIn && (
              <span className={`siwc-badge${planMissing ? " warn" : ""}`}>
                {planMissing ? "未授权订阅额度" : "Using ChatGPT plan"}
              </span>
            )}
          </div>
          {siwcLoggedIn ? (
            <>
              <div className="siwc-account">
                <span className="siwc-email" title={siwc?.email}>
                  {siwc?.email || "已登录 ChatGPT"}
                </span>
                <button className="btn secondary" onClick={onSiwcLogout}>
                  退出登录
                </button>
              </div>
              {planMissing && (
                <div className="siwc-hint">
                  当前授权缺少使用订阅额度的权限（chatgpt.tokens.use.direct），请退出后重新登录并同意授权。
                </div>
              )}
              <div className="siwc-links">
                <button
                  className="link-button"
                  onClick={() => onOpenUrl("https://chatgpt.com/settings/usage")}
                >
                  Manage usage
                </button>
                <span>在 ChatGPT 设置中查看或调整订阅额度使用情况</span>
              </div>
            </>
          ) : (
            <>
              <div className="siwc-desc">
                使用 ChatGPT 订阅额度调用 OpenAI 模型，无需填写 API Key。点击下方按钮后请在系统浏览器中登录
                ChatGPT 并同意授权使用订阅额度。
              </div>
              <button className="btn primary" disabled={siwcPending} onClick={onSiwcLogin}>
                {siwcPending ? "等待浏览器授权…" : "Continue with ChatGPT"}
              </button>
              {siwcPending && (
                <div className="siwc-hint">已在系统浏览器打开授权页面，完成授权后将自动返回此界面。</div>
              )}
            </>
          )}
        </div>
      ) : (
        <label className="field">
          <span>API Key</span>
          <input
            type="password"
            value={draft.apiKey}
            onChange={(event) => onChange({ apiKey: event.target.value })}
            placeholder={config?.hasApiKey ? "已保存，留空保持不变" : "sk-..."}
            spellCheck={false}
          />
        </label>
      )}
      <label className="field">
        <span>联网搜索</span>
        <select
          value={draft.searchProvider}
          onChange={(event) =>
            onChange({ searchProvider: event.target.value as SearchProviderId })
          }
        >
          <option value="deepseek">DeepSeek Search API</option>
          <option value="off">关闭</option>
        </select>
      </label>
      {draft.searchProvider !== "off" && (
        <label className="field">
          <span>搜索 API Key（可选）</span>
          <input
            type="password"
            value={draft.searchApiKey}
            onChange={(event) => onChange({ searchApiKey: event.target.value })}
            placeholder={
              config?.hasSearchApiKey ? "已保存，留空保持不变" : "留空则复用上方模型 API Key"
            }
            spellCheck={false}
          />
        </label>
      )}
      <div className="settings-hint">
        Mock 模式无需 API Key，可离线验证完整 Agent 链路。厂商预设已内置默认端点、模型与能力
        （如 DeepSeek、MiniMax、Anthropic），切换后自动带出，仍可手动修改；OpenAI 兼容接口支持任何提供
        /chat/completions 的服务（如 OpenAI、本地模型网关）。
        「ChatGPT 订阅（SIWC）」通过 OAuth 登录使用 ChatGPT 订阅额度，模型列表随账号动态拉取，不提供余额查询。
        「支持图片输入」仅在所选模型具备视觉能力时开启；关闭后图片会被省略并以文本占位告知模型。
        「上下文窗口」用于估算上下文预算，超出时自动裁剪较早历史与超长工具结果，建议与模型实际窗口一致。
        联网搜索通过 DeepSeek Search / Fetch API 获取实时信息，搜索词与抓取的网页地址会发送给该服务；
        未单独配置搜索 API Key 时复用上方模型 API Key。
      </div>
      <div className="settings-actions">
        <button className="btn primary" onClick={onSave}>
          保存
        </button>
      </div>
    </div>
  );
}
