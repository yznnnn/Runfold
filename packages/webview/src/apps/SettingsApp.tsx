import { useEffect, useRef, useState } from "react";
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
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { SettingsPanel, type SearchDraft } from "../components/SettingsPanel";
import { SourceModal } from "../components/SourceModal";
import { vscode } from "../vscodeApi";

type ModalState = { mode: "add" } | { mode: "edit"; source: ModelSourceInfo };

export function SettingsApp({ embedded = false }: { embedded?: boolean } = {}) {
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

  const content = (
    <>
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <SettingsPanel
        sources={sources}
        providers={providers}
        config={config}
        siwc={siwc}
        speech={speech}
        searchDraft={searchDraft}
        onAddSource={() => setModal({ mode: "add" })}
        onEditSource={(source) => setModal({ mode: "edit", source })}
        onDuplicateSource={(id) => vscode.postMessage({ type: "duplicate_source", id })}
        onDeleteSource={(id) => vscode.postMessage({ type: "delete_source", id })}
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
        httpsCert={httpsCert}
        certDownloaded={certDownloaded}
        onDownloadCertificate={downloadHttpsCertificate}
        readOnly={instance?.mode === "client"}
        serverUrl={instance?.client.serverUrl ?? ""}
      />
      {modal && (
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
      )}
    </>
  );
  return embedded ? (
    <div className="drawer-pane">{content}</div>
  ) : (
    <div className="agent-root">{content}</div>
  );
}
