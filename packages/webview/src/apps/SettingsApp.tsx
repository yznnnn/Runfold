import { useEffect, useState } from "react";
import { DEFAULT_CONTEXT_WINDOW, type AgentProvider, type SearchProviderId } from "@native-agent/agent-core";
import type { ExtensionToWebviewMessage, PublicConfig } from "@native-agent/protocol";
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { SettingsPanel, type DraftConfig } from "../components/SettingsPanel";
import { vscode } from "../vscodeApi";

export function SettingsApp() {
  const [config, setConfig] = useState<PublicConfig | null>(null);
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

  const updateDraft = (patch: Partial<DraftConfig>) => {
    setDraft((current) => {
      const next = { ...current, ...patch };
      if (patch.provider && patch.provider !== current.provider) {
        if (patch.provider === "anthropic" && current.baseUrl === "https://api.openai.com/v1") {
          next.baseUrl = "https://api.anthropic.com";
        } else if (patch.provider === "openai" && current.baseUrl === "https://api.anthropic.com") {
          next.baseUrl = "https://api.openai.com/v1";
        }
      }
      return next;
    });
  };

  return (
    <div className="agent-root">
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <SettingsPanel
        draft={draft}
        config={config}
        onChange={updateDraft}
        onSave={saveSettings}
      />
    </div>
  );
}
