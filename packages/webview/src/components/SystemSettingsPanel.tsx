import type { SearchProviderId } from "@runfold/agent-core";
import type {
  HttpsCertificateInfo,
  PublicConfig,
  SpeechLanguage,
  SpeechStatusInfo,
} from "@runfold/protocol";
import { InstancePanel } from "./InstancePanel";

export interface SearchDraft {
  searchProvider: SearchProviderId;
  searchApiKey: string;
}

/** 系统设置：运行模式、联网搜索、本地语音输入与局域网 HTTPS 证书 */
export function SystemSettingsPanel({
  config,
  speech,
  httpsCert,
  certDownloaded,
  searchDraft,
  onSearchChange,
  onSaveSearch,
  onDownloadSpeech,
  onCancelSpeechDownload,
  onChooseSpeechDir,
  onResetSpeechDir,
  onSpeechLanguageChange,
  onDownloadCertificate,
  readOnly = false,
  serverUrl = "",
}: {
  readOnly?: boolean;
  serverUrl?: string;
  config: PublicConfig | null;
  speech: SpeechStatusInfo | null;
  httpsCert: HttpsCertificateInfo | null;
  certDownloaded: boolean;
  searchDraft: SearchDraft;
  onSearchChange: (patch: Partial<SearchDraft>) => void;
  onSaveSearch: () => void;
  onDownloadSpeech: () => void;
  onCancelSpeechDownload: () => void;
  onChooseSpeechDir: () => void;
  onResetSpeechDir: () => void;
  onSpeechLanguageChange: (language: SpeechLanguage) => void;
  onDownloadCertificate: () => void;
}) {
  const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
  const speechDownloading = Boolean(speech?.download);
  const speechPercent = speech?.download
    ? Math.min(
        100,
        Math.round((speech.download.receivedBytes / Math.max(1, speech.download.totalBytes)) * 100),
      )
    : 0;
  const speechStatusText = !speech
    ? "正在读取本地语音状态…"
    : speech.download
      ? "正在下载本地语音模型…"
      : speech.ready
        ? "模型已就绪（本地离线识别，不调用任何云端接口）"
        : speech.modelInstalled && !speech.engineAvailable
          ? "模型已安装，但本地语音引擎不可用，请重新构建并安装扩展"
          : !speech.modelInstalled && !speech.engineAvailable
            ? "未安装语音模型（本地语音引擎不可用）"
            : "未安装语音模型";
  const speechStatusTone = speech?.download
    ? "downloading"
    : speech?.ready
      ? "ready"
      : speech?.modelInstalled && !speech.engineAvailable
        ? "error"
        : "missing";

  return (
    <div className="settings-panel">
      {readOnly && (
        <div className="instance-readonly-banner">
          客户端模式：共享配置由中心服务器统一管理{serverUrl ? `（${serverUrl}）` : ""}，当前为只读展示；如需独立配置请切换到本地模式。
        </div>
      )}
      <InstancePanel embedded />

      <div className="settings-divider" />
      <div className="settings-title">联网搜索</div>
      <label className="field">
        <span>搜索服务</span>
        <select
          value={searchDraft.searchProvider}
          disabled={readOnly}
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
          <span>搜索 API Key</span>
          <input
            type="password"
            value={searchDraft.searchApiKey}
            disabled={readOnly}
            onChange={(event) => onSearchChange({ searchApiKey: event.target.value })}
            placeholder={
              config?.hasSearchApiKey
                ? "已保存，留空保持不变"
                : "未配置，需填写后联网搜索才可用"
            }
            spellCheck={false}
          />
        </label>
      )}
      <div className="settings-actions">
        <button className="btn primary" disabled={readOnly} onClick={onSaveSearch}>
          保存搜索设置
        </button>
      </div>
      <details className="settings-notes">
        <summary>说明</summary>
        <div className="settings-hint">
          联网搜索为全局设置，使用独立的搜索 API Key（不会复用模型 API Key），未配置时联网搜索与网页抓取工具保持禁用；搜索词与抓取的网页地址会发送给该服务。
        </div>
      </details>

      <div className="settings-divider" />
      <div className="settings-title">本地语音输入</div>
      <div className={`speech-status speech-status-${speechStatusTone}`}>
        <span className="speech-status-dot" aria-hidden="true" />
        <span>{speechStatusText}</span>
      </div>
      {speech?.download && (
        <div className="speech-progress">
          <div className="speech-progress-track">
            <div className="speech-progress-fill" style={{ width: `${speechPercent}%` }} />
          </div>
          <div className="speech-progress-text">
            {speechPercent}% · {(speech.download.receivedBytes / 1024 / 1024).toFixed(1)} /{" "}
            {(speech.download.totalBytes / 1024 / 1024).toFixed(1)} MB
          </div>
        </div>
      )}
      {speech?.error && <div className="speech-error">{speech.error}</div>}
      <label className="field">
        <span>识别语言</span>
        <select
          value={speech?.language ?? "auto"}
          disabled={speechDownloading || !speech || readOnly}
          onChange={(event) => onSpeechLanguageChange(event.target.value as SpeechLanguage)}
        >
          <option value="auto">自动检测（中/英/粤/日/韩）</option>
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
      </label>
      <div className="speech-path" title={speech?.modelDir ?? ""}>
        模型目录：{speech?.modelDir ?? "—"}
        {speech ? (speech.customDir ? "（自定义）" : "（默认）") : ""}
      </div>
      <div className="settings-actions">
        {speechDownloading ? (
          <button className="btn secondary" onClick={onCancelSpeechDownload}>
            取消下载
          </button>
        ) : (
          <button className="btn primary" disabled={!speech} onClick={onDownloadSpeech}>
            {speech?.modelInstalled ? "重新下载模型（约 228MB）" : "下载模型（约 228MB）"}
          </button>
        )}
        <button
          className="btn secondary"
          disabled={speechDownloading || !speech || readOnly}
          onClick={onChooseSpeechDir}
        >
          选择本地目录
        </button>
        {speech?.customDir && (
          <button
            className="btn secondary"
            disabled={speechDownloading || readOnly}
            onClick={onResetSpeechDir}
          >
            恢复默认目录
          </button>
        )}
      </div>
      <details className="settings-notes">
        <summary>说明</summary>
        <div className="settings-hint">
          本地语音输入使用 SenseVoiceSmall int8 模型在本机离线转写，音频与文本不会上传到任何厂商接口；模型文件约 228MB，下载后保存在本地模型目录，也可选择已手动放置 model.int8.onnx 与 tokens.txt 的本地目录。
        </div>
      </details>

      {httpsCert?.available && (
        <>
          <div className="settings-divider" />
          <div className="settings-title">局域网 HTTPS 证书</div>
          <div className="settings-hint">
            当前通过 HTTPS 访问本地测试环境。在浏览器所在电脑安装受信任证书后，可消除证书警告并正常加载 Webview 与语音输入；浏览器安全策略不允许网页静默安装根证书，需要下载后确认安装一次。
          </div>
          <div className="settings-actions">
            <button type="button" className="btn primary" onClick={onDownloadCertificate}>
              一键下载证书
            </button>
          </div>
          {certDownloaded && (
            <div className="cert-steps">
              {isWindows ? (
                <>
                  已开始下载 <code>runfold-dev-cert.cer</code>：双击该文件 → 安装证书 → 当前用户 →
                  将所有的证书都放入下列存储 → 浏览选择「受信任的根证书颁发机构」→ 完成，然后完全关闭并重新打开浏览器。
                </>
              ) : isMac ? (
                <>
                  已开始下载 <code>runfold-dev-cert.cer</code>：双击导入「钥匙串访问」，在证书详情中将信任设置为「始终信任」，然后刷新页面。
                </>
              ) : (
                <>
                  已开始下载 <code>runfold-dev-cert.cer</code>：请将该证书导入系统受信任根证书存储，然后刷新页面。
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
