import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { AgentProvider } from "@runfold/core";
import type { ModelParams } from "@runfold/core";
import type {
  ModelOptionInfo,
  ModelSourceInfo,
  ProviderPresetInfo,
  SaveSourceInput,
  SiwcStatusInfo,
} from "@runfold/protocol";
import { formatContextWindow, formatTokenCount } from "../format";
import { Modal } from "../ui/Modal";
import { ProviderIcon } from "./ProviderIcon";

interface SourceDraft {
  name: string;
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  params: Record<string, string>;
}

function stringifyParams(params: ModelParams | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null) {
      result[key] = String(value);
    }
  }
  return result;
}

function createDraft(
  mode: "add" | "edit",
  source: ModelSourceInfo | undefined,
  providers: readonly ProviderPresetInfo[],
  defaultProviderId: string,
): SourceDraft {
  if (mode === "edit" && source) {
    return {
      name: source.name,
      provider: source.provider,
      baseUrl: source.baseUrl,
      model: source.model,
      apiKey: "",
      params: stringifyParams(source.params),
    };
  }
  const preset = providers.find((item) => item.id === defaultProviderId) ?? providers[0];
  return {
    name: "",
    provider: preset?.id ?? "mock",
    baseUrl: preset?.defaultBaseUrl ?? "",
    model: preset?.defaultModel ?? "",
    apiKey: "",
    params: {},
  };
}

export function SourceModal({
  mode,
  source,
  providers,
  siwc,
  defaultProviderId,
  onClose,
  onSubmit,
  onSiwcLogin,
  onSiwcLogout,
  onOpenUrl,
}: {
  mode: "add" | "edit";
  source?: ModelSourceInfo;
  providers: readonly ProviderPresetInfo[];
  siwc: SiwcStatusInfo | null;
  defaultProviderId: string;
  onClose: () => void;
  onSubmit: (input: SaveSourceInput) => void;
  onSiwcLogin: () => void;
  onSiwcLogout: () => void;
  onOpenUrl: (url: string) => void;
}) {
  const [draft, setDraft] = useState<SourceDraft>(() =>
    createDraft(mode, source, providers, defaultProviderId),
  );
  const [modelListOpen, setModelListOpen] = useState(false);
  const modelBoxRef = useRef<HTMLDivElement | null>(null);
  const activePreset = providers.find((item) => item.id === draft.provider);
  const isSiwc = activePreset?.auth === "siwc";

  useEffect(() => {
    if (!modelListOpen) {
      return;
    }
    const onMouseDown = (event: MouseEvent) => {
      if (!modelBoxRef.current?.contains(event.target as Node)) {
        setModelListOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [modelListOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const siwcPending = siwc?.pending === true;
  const siwcLoggedIn = siwc?.loggedIn === true;
  const planMissing = siwcLoggedIn && siwc?.planEnabled === false;

  const modelById = new Map<string, ModelOptionInfo>();
  for (const model of activePreset?.models ?? []) {
    if (!modelById.has(model.id)) {
      modelById.set(model.id, model);
    }
  }
  if (isSiwc) {
    for (const model of siwc?.models ?? []) {
      if (!modelById.has(model.id)) {
        modelById.set(model.id, model);
      }
    }
  }
  const modelOptions = [...modelById.values()];
  const draftModel = modelById.get(draft.model);
  const paramFields = draftModel?.paramFields ?? [];
  const contextWindow =
    draftModel?.contextWindow ??
    (mode === "edit" && source && source.provider === draft.provider && source.model === draft.model
      ? source.contextWindow
      : activePreset?.defaultContextWindow);

  const update = (patch: Partial<SourceDraft>) => {
    setDraft((current) => {
      const next = { ...current, ...patch };
      if (patch.provider !== undefined && patch.provider !== current.provider) {
        const preset = providers.find((item) => item.id === patch.provider);
        next.params = {};
        if (preset) {
          if (preset.defaultBaseUrl) {
            next.baseUrl = preset.defaultBaseUrl;
          }
          if (preset.defaultModel) {
            next.model = preset.defaultModel;
          }
        }
      } else if (patch.model !== undefined && patch.model !== current.model) {
        next.params = {};
      }
      return next;
    });
  };

  const updateParam = (key: string, value: string) => {
    setDraft((current) => ({
      ...current,
      params: { ...current.params, [key]: value },
    }));
  };

  const submit = () => {
    const params: Record<string, string | number> = {};
    for (const field of paramFields) {
      const fallback =
        field.defaultValue !== undefined ? String(field.defaultValue) : field.kind === "select" ? "" : "";
      const raw = draft.params[field.key] ?? fallback;
      if (field.kind === "number") {
        const numeric = Number(raw);
        if (Number.isFinite(numeric)) {
          params[field.key] = numeric;
        }
      } else {
        params[field.key] = raw;
      }
    }
    onSubmit({
      ...(mode === "edit" && source ? { id: source.id } : {}),
      name: draft.name.trim() || undefined,
      provider: draft.provider,
      baseUrl: draft.baseUrl,
      model: draft.model.trim() || undefined,
      apiKey: draft.apiKey.trim() || undefined,
      params: params as ModelParams,
    });
  };

  return (
    <Modal
      className="source-modal-overlay"
      portal={false}
      backdropEvent="mousedown"
      ariaLabel={mode === "add" ? "添加模型配置" : "编辑模型配置"}
      onClose={onClose}
    >
      <div className="source-modal">
        <div className="source-modal-head">
          <span>{mode === "add" ? "添加模型配置" : "编辑模型配置"}</span>
          <button className="icon-button" title="关闭" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <label className="field">
          <span>名称</span>
          <input
            value={draft.name}
            onChange={(event) => update({ name: event.target.value })}
            placeholder={`留空使用 ${activePreset?.label ?? draft.provider}`}
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>Provider</span>
          <div className="select-with-icon">
            <ProviderIcon providerId={draft.provider} size={15} />
            <select
              value={draft.provider}
              onChange={(event) => update({ provider: event.target.value as AgentProvider })}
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
          </div>
        </label>
        <label className="field">
          <span>Base URL</span>
          <input
            value={draft.baseUrl}
            onChange={(event) => update({ baseUrl: event.target.value })}
            placeholder={activePreset?.defaultBaseUrl || "https://api.openai.com/v1"}
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>模型</span>
          <div className="model-combobox" ref={modelBoxRef}>
            <input
              value={draft.model}
              onChange={(event) => update({ model: event.target.value })}
              onFocus={() => setModelListOpen(true)}
              onClick={() => setModelListOpen(true)}
              placeholder={activePreset?.defaultModel || "gpt-4o-mini"}
              spellCheck={false}
              autoComplete="off"
            />
            {modelOptions.length > 0 && (
              <button
                type="button"
                className="model-combobox-toggle"
                title="展开模型列表"
                aria-label="展开模型列表"
                aria-expanded={modelListOpen}
                onClick={() => setModelListOpen((open) => !open)}
              >
                <svg
                  className={`model-combobox-chevron${modelListOpen ? " open" : ""}`}
                  viewBox="0 0 24 24"
                  width="11"
                  height="11"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </button>
            )}
            {modelListOpen && modelOptions.length > 0 && (
              <div className="model-combobox-list" role="listbox">
                {modelOptions.map((model) => {
                  const selected = model.id === draft.model;
                  return (
                    <button
                      key={model.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`model-combobox-option${selected ? " selected" : ""}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        update({ model: model.id });
                        setModelListOpen(false);
                      }}
                    >
                      <span className="model-combobox-name">{model.name ?? model.id}</span>
                      {model.name && <span className="model-combobox-id">{model.id}</span>}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </label>
        {contextWindow !== undefined && (
          <div className="field">
            <span>上下文长度</span>
            <div className="field-static" title="按模型元数据自动带出，不可手动修改">
              {formatContextWindow(contextWindow)}（{formatTokenCount(contextWindow)} tokens）
            </div>
          </div>
        )}
        {paramFields.length > 0 && (
          <div className="param-section">
            <div className="param-section-title">模型参数</div>
            {paramFields.map((field) => {
              const fallback =
                field.defaultValue !== undefined ? String(field.defaultValue) : "";
              const value = draft.params[field.key] ?? fallback;
              return (
                <label className="field" key={field.key} title={field.hint}>
                  <span>{field.label}</span>
                  {field.kind === "select" ? (
                    <select
                      value={value}
                      onChange={(event) => updateParam(field.key, event.target.value)}
                    >
                      {(field.options ?? []).map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="number"
                      min={field.min}
                      max={field.max}
                      step={field.step}
                      value={value}
                      onChange={(event) => updateParam(field.key, event.target.value)}
                      placeholder={fallback}
                      spellCheck={false}
                    />
                  )}
                  {field.hint && <span className="field-hint">{field.hint}</span>}
                </label>
              );
            })}
          </div>
        )}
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
              onChange={(event) => update({ apiKey: event.target.value })}
              placeholder={source?.hasApiKey ? "已保存，留空保持不变" : "sk-..."}
              spellCheck={false}
            />
          </label>
        )}
        <div className="settings-hint">
          每条模型配置对应固定模型及连接参数，模型参数按该模型支持的能力生成并预填官方推荐默认值；
          视觉与上下文窗口能力会自动带出。要使用同厂商的另一个模型，可复制卡片后修改。
        </div>
        <div className="settings-actions">
          <button className="btn primary" onClick={submit}>
            保存
          </button>
          <button className="btn secondary" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </Modal>
  );
}
