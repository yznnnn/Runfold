import { useEffect, useRef, useState } from "react";
import { Settings, Sparkles, Wrench } from "lucide-react";
import type {
  ExtensionToWebviewMessage,
  HttpsCertificateInfo,
  InstanceInfo,
  ModelSourceInfo,
  ProviderPresetInfo,
  PublicConfig,
  SiwcStatusInfo,
  SpeechStatusInfo,
} from "@runfold/protocol";
import { ModelSourcesPanel } from "../components/ModelSourcesPanel";
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { SourceModal } from "../components/SourceModal";
import { SystemSettingsPanel, type SearchDraft } from "../components/SystemSettingsPanel";
import { vscode } from "../vscodeApi";
import { CapabilitiesApp } from "./CapabilitiesApp";

type ModalState = { mode: "add" } | { mode: "edit"; source: ModelSourceInfo };

export type SettingsSection = "model" | "capabilities" | "system";

const SETTINGS_SECTIONS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  icon: typeof Settings;
}> = [
  { id: "model", label: "模型", icon: Sparkles },
  { id: "capabilities", label: "能力", icon: Wrench },
  { id: "system", label: "系统", icon: Settings },
];

/** 设置应用：编辑器区设置面板，左竖导航切换 模型 / 能力 / 系统 */
export function SettingsApp() {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [providers, setProviders] = useState<readonly ProviderPresetInfo[]>([]);
  const [sources, setSources] = useState<readonly ModelSourceInfo[]>([]);
  const [siwc, setSiwc] = useState<SiwcStatusInfo | null>(null);
  const [speech, setSpeech] = useState<SpeechStatusInfo | null>(null);
  const [httpsCert, setHttpsCert] = useState<HttpsCertificateInfo | null>(null);
  const [certDownloaded, setCertDownloaded] = useState(false);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [searchDraft, setSearchDraft] = useState<SearchDraft>({
    searchProvider: "deepseek",
    searchApiKey: "",
  });
  const [instance, setInstance] = useState<InstanceInfo | null>(null);
  const [section, setSection] = useState<SettingsSection>("model");
  const refreshRequestedRef = useRef(false);

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "init": {
          setConfig(message.config);
          setProviders(message.providers);
          setSiwc(message.siwc ?? null);
          setSources(message.sources ?? []);
          setSpeech(message.speech ?? null);
          setInstance(message.instance ?? null);
          setSearchDraft({ searchProvider: message.config.searchProvider, searchApiKey: "" });
          if (message.instance?.mode === "client" && !refreshRequestedRef.current) {
            refreshRequestedRef.current = true;
            vscode.postMessage({ type: "refresh_client_sync" });
          }
          break;
        }
        case "instance_info": {
          setInstance(message.instance);
          break;
        }
        case "siwc_status": {
          setSiwc(message.siwc);
          break;
        }
        case "speech_status": {
          setSpeech(message.speech);
          break;
        }
        case "https_certificate": {
          setHttpsCert(message.certificate);
          break;
        }
        case "providers_updated": {
          setProviders(message.providers);
          break;
        }
        case "sources_updated": {
          setSources(message.sources);
          break;
        }
        case "config_saved": {
          setConfig(message.config);
          setSearchDraft((current) => ({
            ...current,
            searchProvider: message.config.searchProvider,
          }));
          break;
        }
        case "notice": {
          if (message.message === "搜索设置已保存") {
            setSearchDraft((current) => ({ ...current, searchApiKey: "" }));
          }
          setNotice({ level: message.level, message: message.message });
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    vscode.postMessage({ type: "get_https_certificate" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const downloadHttpsCertificate = () => {
    if (!httpsCert?.available || !httpsCert.downloadPath) {
      return;
    }
    const link = document.createElement("a");
    link.href = httpsCert.downloadPath;
    link.download = httpsCert.fileName ?? "runfold-dev-cert.cer";
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setCertDownloaded(true);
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

  const activeSource = sources.find((source) => source.active);
  const readOnly = instance?.mode === "client";
  const serverUrl = instance?.client.serverUrl ?? "";

  const modelPanel = (
    <ModelSourcesPanel
      sources={sources}
      providers={providers}
      siwc={siwc}
      readOnly={readOnly}
      serverUrl={serverUrl}
      onAddSource={() => setModal({ mode: "add" })}
      onEditSource={(source) => setModal({ mode: "edit", source })}
      onDuplicateSource={(id) => vscode.postMessage({ type: "duplicate_source", id })}
      onDeleteSource={(id) => vscode.postMessage({ type: "delete_source", id })}
    />
  );

  const systemPanel = (
    <SystemSettingsPanel
      config={config}
      speech={speech}
      httpsCert={httpsCert}
      certDownloaded={certDownloaded}
      searchDraft={searchDraft}
      onSearchChange={(patch) => setSearchDraft((current) => ({ ...current, ...patch }))}
      onSaveSearch={() =>
        vscode.postMessage({
          type: "save_global_settings",
          settings: {
            searchProvider: searchDraft.searchProvider,
            searchApiKey: searchDraft.searchApiKey.trim() || undefined,
          },
        })
      }
      onDownloadSpeech={() => vscode.postMessage({ type: "download_speech_model" })}
      onCancelSpeechDownload={() => vscode.postMessage({ type: "cancel_speech_download" })}
      onChooseSpeechDir={() => vscode.postMessage({ type: "choose_speech_model_dir" })}
      onResetSpeechDir={() => vscode.postMessage({ type: "reset_speech_model_dir" })}
      onSpeechLanguageChange={(language) =>
        vscode.postMessage({ type: "set_speech_language", language })
      }
      onDownloadCertificate={downloadHttpsCertificate}
      readOnly={readOnly}
      serverUrl={serverUrl}
    />
  );

  const sourceModal = modal && (
    <SourceModal
      key={modal.mode === "edit" ? `edit-${modal.source.id}` : "add"}
      mode={modal.mode}
      source={modal.mode === "edit" ? modal.source : undefined}
      providers={providers}
      siwc={siwc}
      defaultProviderId={activeSource?.provider ?? "mock"}
      onClose={() => setModal(null)}
      onSubmit={(input) => {
        vscode.postMessage({ type: "save_source", source: input });
        setModal(null);
      }}
      onSiwcLogin={siwcLogin}
      onSiwcLogout={siwcLogout}
      onOpenUrl={(url) => vscode.postMessage({ type: "open_url", url })}
    />
  );

  return (
    <div className="settings-page">
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <div className="settings-page-body">
        <nav className="settings-nav" role="tablist" aria-label="设置分类">
          {SETTINGS_SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={section === item.id}
              className={`settings-nav-item${section === item.id ? " active" : ""}`}
              onClick={() => setSection(item.id)}
            >
              <item.icon size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="settings-page-content">
          {section === "model"
            ? modelPanel
            : section === "capabilities"
              ? <CapabilitiesApp embedded />
              : systemPanel}
        </div>
      </div>
      {sourceModal}
    </div>
  );
}
