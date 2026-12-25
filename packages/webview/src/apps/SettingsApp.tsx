import { useEffect, useState } from "react";
import { DEFAULT_CONTEXT_WINDOW, type AgentProvider, type SearchProviderId } from "@native-agent/agent-core";
import type {
  ExtensionToWebviewMessage,
  ProviderPresetInfo,
  PublicConfig,
  SiwcStatusInfo,
} from "@native-agent/protocol";
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { SettingsPanel, type DraftConfig } from "../components/SettingsPanel";
import { vscode } from "../vscodeApi";

export function SettingsApp({ embedded = false }: { embedded?: boolean } = {}) {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [providers, setProviders] = useState<readonly ProviderPresetInfo[]>([]);
  const [siwc, setSiwc] = useState<SiwcStatusInfo | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [draft, setDraft] = useState<DraftConfig>({
    provider: "mock",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKey: "",
    searchProvider: "deepseek",
    searchApiKey: "",
    supportsVision: true,
    contextWindow: String(DEFAULT_CONTEXT_WINDOW),
  });

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "init": {
          setConfig(message.config);
          setProviders(message.providers);
          setSiwc(message.siwc ?? null);
          break;
        }
        case "siwc_status": {
          setSiwc(message.siwc);
          break;
        }
        case "config_saved": {
          setConfig(message.config);
          setNotice({ level: "info", message: "设置已保存" });
          break;
        }
        case "notice": {
          setNotice({ level: message.level, message: message.message });
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => window.removeEventListener("message", handler);
  }, []);

  useEffect(() => {
    const base = config ?? {
      provider: "mock" as AgentProvider,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      hasApiKey: false,
      searchProvider: "deepseek" as SearchProviderId,
      hasSearchApiKey: false,
      supportsVision: true,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
    };
    setDraft({
      provider: base.provider,
      baseUrl: base.baseUrl,
      model: base.model,
      apiKey: "",
      searchProvider: base.searchProvider,
      searchApiKey: "",
      supportsVision: base.supportsVision,
      contextWindow: String(base.contextWindow),
    });
  }, [config]);

  const saveSettings = () => {
    const parsedContextWindow = Number(draft.contextWindow);
    vscode.postMessage({
      type: "save_config",
      config: {
        provider: draft.provider,
        baseUrl: draft.baseUrl,
        model: draft.model,
        apiKey: draft.apiKey.trim() || undefined,
        searchProvider: draft.searchProvider,
        searchApiKey: draft.searchApiKey.trim() || undefined,
        supportsVision: draft.supportsVision,
        contextWindow:
          Number.isFinite(parsedContextWindow) && parsedContextWindow > 0
            ? Math.round(parsedContextWindow)
            : undefined,
      },
    });
  };

  const siwcLogin = () => {
    setSiwc((current) => ({
      loggedIn: current?.loggedIn ?? false,
      pending: true,
      ...(current?.email ? { email: current.email } : {}),
      ...(current?.planEnabled !== undefined ? { planEnabled: current.planEnabled } : {}),
      ...(current?.models ? { models: current.models } : {}),
    }));
    vscode.postMessage({ type: "siwc_login" });
  };

  const siwcLogout = () => {
    vscode.postMessage({ type: "siwc_logout" });
  };

  const updateDraft = (patch: Partial<DraftConfig>) => {
    setDraft((current) => {
      const next = { ...current, ...patch };
      const findPreset = (id: string) => providers.find((item) => item.id === id);
      if (patch.provider && patch.provider !== current.provider) {
        const preset = findPreset(patch.provider);
        if (preset) {
          if (preset.defaultBaseUrl) {
            next.baseUrl = preset.defaultBaseUrl;
          }
          if (preset.defaultModel) {
            next.model = preset.defaultModel;
          }
          next.supportsVision = preset.defaultSupportsVision;
          next.contextWindow = String(preset.defaultContextWindow);
        }
      } else if (patch.model !== undefined && patch.model !== current.model) {
        const modelMeta = findPreset(next.provider)?.models.find(
          (item) => item.id === patch.model,
        );
        if (modelMeta) {
          if (typeof modelMeta.supportsVision === "boolean") {
            next.supportsVision = modelMeta.supportsVision;
          }
          if (modelMeta.contextWindow) {
            next.contextWindow = String(modelMeta.contextWindow);
          }
        }
      }
      return next;
    });
  };

  const content = (
    <>
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <SettingsPanel
        draft={draft}
        config={config}
        providers={providers}
        siwc={siwc}
        onChange={updateDraft}
        onSave={saveSettings}
        onSiwcLogin={siwcLogin}
        onSiwcLogout={siwcLogout}
        onOpenUrl={(url) => vscode.postMessage({ type: "open_url", url })}
      />
    </>
  );
  return embedded ? (
    <div className="drawer-pane">{content}</div>
  ) : (
    <div className="agent-root">{content}</div>
  );
}
