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
import { mainChannel, vscode } from "../vscodeApi";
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

/** Runfold 品牌标识：与扩展图标同源的矢量图形，颜色跟随主题前景色 */
function RunfoldLogo({ size }: { size: number }) {
  return (
    <svg
      className="settings-brand-logo"
      viewBox="0 0 1254 1254"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
    >
      <g transform="translate(10 0)">
        <path
          fillRule="evenodd"
          d="M382 394C382 233 514 100 675 100C839 100 969 240 969 411C969 486 938 544 888 583C971 648 1014 725 1014 828C1014 1016 842 1154 615 1154C423 1154 252 1043 191 897C291 1018 599 1067 599 874C599 697 377 558 239 535C363 624 522 743 522 854C522 969 290 942 189 842Q143 798 134 698C119 558 135 425 180 425C215 425 245 498 410 517C390 473 382 441 382 394Z M968 579C1110 602 1170 740 1066 856C1076 741 1024 642 968 579Z M677 504C664 498 666 486 682 479C722 462 723 439 755 439C781 439 789 462 846 449C863 445 868 460 855 472C810 519 732 535 677 504Z M554 367a56 60 -10 1 0 112 0a56 60 -10 1 0 -112 0Z M810 321a49 55 -10 1 0 98 0a49 55 -10 1 0 -98 0Z"
        />
      </g>
    </svg>
  );
}

/** 设置应用：编辑器区设置面板，顶栏展示品牌信息，左竖导航切换 模型 / 能力 / 系统 */
export function SettingsApp() {
  const [version] = useState(
    () => document.getElementById("root")?.dataset.version?.trim() ?? "",
  );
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
    const unsubscribe = mainChannel.onMessage(
      [
        "init",
        "instance_info",
        "siwc_status",
        "speech_status",
        "https_certificate",
        "providers_updated",
        "sources_updated",
        "config_saved",
        "notice",
      ],
      (message) => {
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
      },
    );
    vscode.postMessage({ type: "init" });
    vscode.postMessage({ type: "get_https_certificate" });
    return unsubscribe;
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
      <header className="settings-topbar">
        <RunfoldLogo size={18} />
        <span className="settings-brand-name">Runfold</span>
        {version && <span className="settings-brand-version">v{version}</span>}
      </header>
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
