import { useEffect, useRef, useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import type {
  ExtensionToWebviewMessage,
  InstanceConfigPatch,
  InstanceInfo,
  InstanceMode,
} from "@runfold/protocol";
import { vscode } from "../vscodeApi";
import { NoticeBanner, type NoticeState } from "./NoticeBanner";

const MODE_LABEL: Record<InstanceMode, string> = {
  local: "本地模式",
  client: "客户端模式",
  server: "服务器模式",
};

interface DraftState {
  machineName: string;
  mode: InstanceMode;
  localDataDir: string;
  clientServerUrl: string;
  clientDataDir: string;
  clientToken: string;
  serverDataDir: string;
  serverHost: string;
  serverPort: string;
}

function toDraft(info: InstanceInfo): DraftState {
  return {
    machineName: info.machineName,
    mode: info.mode,
    localDataDir: info.local.dataDir ?? "",
    clientServerUrl: info.client.serverUrl,
    clientDataDir: info.client.dataDir ?? "",
    clientToken: "",
    serverDataDir: info.server.dataDir ?? "",
    serverHost: info.server.host,
    serverPort: String(info.server.port),
  };
}

export function InstancePanel({ embedded = false }: { embedded?: boolean } = {}) {
  const [info, setInfo] = useState<InstanceInfo | null>(null);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const dirtyRef = useRef(false);

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "init": {
          if (message.instance) {
            setInfo(message.instance);
            if (!dirtyRef.current) {
              setDraft(toDraft(message.instance));
            }
          }
          break;
        }
        case "instance_info": {
          setInfo(message.instance);
          if (!dirtyRef.current) {
            setDraft(toDraft(message.instance));
          }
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
    vscode.postMessage({ type: "get_instance_info" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const update = (patch: Partial<DraftState>) => {
    dirtyRef.current = true;
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };

  const save = () => {
    if (!draft) {
      return;
    }
    const port = Number.parseInt(draft.serverPort, 10);
    if (!Number.isInteger(port)) {
      setNotice({ level: "error", message: "服务器端口必须是 1024–65535 之间的整数" });
      return;
    }
    const patch: InstanceConfigPatch = {
      machineName: draft.machineName.trim(),
      mode: draft.mode,
      local: { dataDir: draft.localDataDir.trim() || null },
      client: {
        serverUrl: draft.clientServerUrl.trim(),
        dataDir: draft.clientDataDir.trim() || null,
      },
      server: {
        dataDir: draft.serverDataDir.trim() || null,
        host: draft.serverHost.trim(),
        port,
      },
    };
    dirtyRef.current = false;
    vscode.postMessage({ type: "save_instance_config", patch });
  };

  const copyToken = () => {
    const token = info?.server.token;
    if (!token) {
      return;
    }
    void navigator.clipboard?.writeText(token).then(
      () => setNotice({ level: "info", message: "服务器访问令牌已复制" }),
      () => setNotice({ level: "error", message: "复制失败，请手动选择复制" }),
    );
  };

  if (!info || !draft) {
    return (
      <div className={embedded ? "instance-panel" : "settings-panel instance-panel"}>
        {!embedded && <NoticeBanner notice={notice} onClose={() => setNotice(null)} />}
        <div className="settings-hint">正在读取实例配置…</div>
      </div>
    );
  }

  const sync = info.sync;
  const isClient = info.mode === "client";

  return (
    <div className={embedded ? "instance-panel" : "settings-panel instance-panel"}>
      {!embedded && <NoticeBanner notice={notice} onClose={() => setNotice(null)} />}
      <div className="settings-title">运行模式</div>
      <div className="instance-summary">
        <div>
          当前模式：<strong>{MODE_LABEL[info.mode]}</strong>
          {isClient && <span className="capability-badge">共享配置只读</span>}
        </div>
        <div className="instance-kv">
          <span>机器标识</span>
          <code>{info.machineKey}</code>
        </div>
        <div className="instance-kv">
          <span>活跃数据目录</span>
          <code>{info.dataDir}</code>
        </div>
        <div className="instance-kv">
          <span>实例配置文件</span>
          <code>{info.filePath}</code>
        </div>
      </div>

      {info.warnings.length > 0 && (
        <div className="instance-warnings">
          <div className="instance-warnings-title">
            数据目录结构不兼容，请清空目录或更换数据目录：
          </div>
          <ul>
            {info.warnings.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      <label className="field">
        <span>机器名称</span>
        <input
          type="text"
          value={draft.machineName}
          onChange={(event) => update({ machineName: event.target.value })}
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>运行模式</span>
        <select
          value={draft.mode}
          onChange={(event) => update({ mode: event.target.value as InstanceMode })}
        >
          <option value="local">本地模式（纯离线自用）</option>
          <option value="client">客户端模式（接入中心服务器，配置只读）</option>
          <option value="server">服务器模式（本机作为中心服务器）</option>
        </select>
      </label>
      <label className="field">
        <span>本地模式数据目录</span>
        <input
          type="text"
          value={draft.localDataDir}
          placeholder="留空使用默认 <globalStorage>/local"
          onChange={(event) => update({ localDataDir: event.target.value })}
          spellCheck={false}
        />
      </label>

      {draft.mode === "client" && (
        <>
          <div className="settings-subtitle">客户端连接</div>
          <div className="instance-sync-row">
            <span className={`speech-status-dot ${sync?.online ? "instance-online" : "instance-offline"}`} />
            <span>
              {sync?.online
                ? `已连接中心服务器${sync.lastSyncAt ? `，最近同步 ${new Date(sync.lastSyncAt).toLocaleTimeString()}` : ""}`
                : `离线${sync?.error ? `：${sync.error}` : ""}`}
            </span>
            <button
              type="button"
              className="btn secondary"
              onClick={() => vscode.postMessage({ type: "refresh_client_sync" })}
            >
              <RefreshCw size={13} /> 刷新同步
            </button>
          </div>
          <label className="field">
            <span>服务器地址</span>
            <input
              type="text"
              value={draft.clientServerUrl}
              placeholder="例如 http://192.168.1.10:18765"
              onChange={(event) => update({ clientServerUrl: event.target.value })}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>客户端缓存目录</span>
            <input
              type="text"
              value={draft.clientDataDir}
              placeholder="留空使用默认 <globalStorage>/client"
              onChange={(event) => update({ clientDataDir: event.target.value })}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>访问令牌</span>
            <input
              type="password"
              value={draft.clientToken}
              placeholder={info.client.hasToken ? "已配置，留空保持不变" : "尚未配置，请填写服务器访问令牌"}
              onChange={(event) => update({ clientToken: event.target.value })}
              spellCheck={false}
            />
          </label>
          <div className="settings-actions">
            <button
              type="button"
              className="btn secondary"
              disabled={!draft.clientToken.trim()}
              onClick={() => {
                const token = draft.clientToken.trim();
                dirtyRef.current = false;
                vscode.postMessage({ type: "set_client_token", token });
              }}
            >
              保存访问令牌
            </button>
          </div>
        </>
      )}

      {draft.mode === "server" && (
        <>
          <div className="settings-subtitle">服务器监听</div>
          <div className="instance-sync-row">
            <span
              className={`speech-status-dot ${
                info.server.running ? "instance-online" : "instance-offline"
              }`}
            />
            <span>
              {info.server.running
                ? `服务运行中：http://${info.server.host}:${info.server.port}/admin`
                : info.server.error ?? "服务未启动（重载窗口或修复配置后生效）"}
            </span>
          </div>
          <label className="field">
            <span>服务器数据目录</span>
            <input
              type="text"
              value={draft.serverDataDir}
              placeholder="留空复用本地模式数据目录"
              onChange={(event) => update({ serverDataDir: event.target.value })}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>监听地址</span>
            <input
              type="text"
              value={draft.serverHost}
              placeholder="127.0.0.1 仅本机；局域网共享填 0.0.0.0"
              onChange={(event) => update({ serverHost: event.target.value })}
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>监听端口</span>
            <input
              type="text"
              inputMode="numeric"
              value={draft.serverPort}
              onChange={(event) => update({ serverPort: event.target.value })}
              spellCheck={false}
            />
          </label>
          {info.mode === "server" && info.server.token && (
            <>
              <div className="instance-kv">
                <span>访问令牌（保存于 SecretStorage）</span>
              </div>
              <div className="instance-token-row">
                <code className="instance-token">{info.server.token}</code>
                <button type="button" className="btn secondary" onClick={copyToken}>
                  <Copy size={13} /> 复制
                </button>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    if (window.confirm("重新生成后旧令牌立即失效，需要重载窗口并更新所有客户端。继续？")) {
                      vscode.postMessage({ type: "regenerate_server_token" });
                    }
                  }}
                >
                  重新生成
                </button>
              </div>
            </>
          )}
        </>
      )}

      <div className="settings-actions">
        <button type="button" className="btn primary" onClick={save}>
          保存实例配置
        </button>
        <button
          type="button"
          className="btn secondary"
          onClick={() => vscode.postMessage({ type: "reload_window" })}
        >
          重载窗口
        </button>
      </div>
      <div className="settings-hint">
        修改运行模式、任一数据目录或服务器监听地址后需要重载窗口生效。模式切换不会自动迁移数据：本地模式数据目录保留作为备份，客户端模式使用独立缓存目录并由服务器同步填充。
        访问令牌保存在 VS Code SecretStorage，不写入 instance.json。共享配置中的 API Key 与登录凭据会随 settings.json 明文同步，跨机请使用 HTTPS 或置于可信内网 / VPN。
        客户端模式下共享配置与技能由中心服务器统一管理、只读展示；需要本机独立配置时请切换回本地模式。
      </div>
    </div>
  );
}
