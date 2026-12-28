import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { SessionSummary } from "@runfold/agent-core";
import type { ExtensionToWebviewMessage } from "@runfold/protocol";
import { InstancePanel } from "../components/InstancePanel";
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { SessionHistoryPanel } from "../components/SessionHistoryPanel";
import { vscode } from "../vscodeApi";
import { CapabilitiesApp } from "./CapabilitiesApp";
import { SettingsApp } from "./SettingsApp";

type SettingsTab = "model" | "capabilities" | "instance";

export function HistoryApp() {
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("model");
  const settingsOpenRef = useRef(false);
  settingsOpenRef.current = settingsOpen;

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "session_list": {
          setSessions(message.sessions);
          setActiveId(message.activeId);
          setOpenIds(message.openIds);
          setEditingId((current) =>
            current && message.sessions.some((session) => session.id === current) ? current : null,
          );
          setConfirmDeleteId((current) =>
            current && message.sessions.some((session) => session.id === current) ? current : null,
          );
          break;
        }
        case "notice": {
          // 设置抽屉打开时由抽屉内的设置/能力面板展示提示，避免关闭抽屉后残留
          if (!settingsOpenRef.current) {
            setNotice({ level: message.level, message: message.message });
          }
          break;
        }
        case "open_settings": {
          setSettingsTab("model");
          setSettingsOpen(true);
          setNotice(null);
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
    if (!settingsOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSettingsOpen(false);
        setNotice(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen]);

  const closeSettings = () => {
    setSettingsOpen(false);
    setNotice(null);
  };

  const openSession = (id: string) => {
    vscode.postMessage({ type: "open_session", id });
  };

  const startRename = (session: SessionSummary) => {
    setConfirmDeleteId(null);
    setEditingId(session.id);
    setEditingTitle(session.title);
  };

  const submitRename = (id: string) => {
    const title = editingTitle.trim();
    if (!title) {
      return;
    }
    vscode.postMessage({ type: "rename_session", id, title });
    setEditingId(null);
    setEditingTitle("");
  };

  const cancelRename = () => {
    setEditingId(null);
    setEditingTitle("");
  };

  const requestDelete = (id: string) => {
    setEditingId(null);
    setEditingTitle("");
    setConfirmDeleteId(id);
  };

  const confirmDelete = (id: string) => {
    vscode.postMessage({ type: "delete_session", id });
    setConfirmDeleteId(null);
  };

  return (
    <div className="agent-root">
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <SessionHistoryPanel
        sessions={sessions}
        activeId={activeId}
        openIds={openIds}
        busy={false}
        editingId={editingId}
        editingTitle={editingTitle}
        confirmDeleteId={confirmDeleteId}
        onLoad={openSession}
        onStartRename={startRename}
        onEditingTitleChange={setEditingTitle}
        onSubmitRename={submitRename}
        onCancelRename={cancelRename}
        onRequestDelete={requestDelete}
        onConfirmDelete={confirmDelete}
        onCancelDelete={() => setConfirmDeleteId(null)}
      />
      {settingsOpen && (
        <div className="settings-overlay" role="presentation" onClick={closeSettings}>
          <section
            className="settings-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="模型与能力设置"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="settings-drawer-head">
              <span className="settings-drawer-title">设置</span>
              <button
                type="button"
                className="icon-button"
                title="关闭设置"
                aria-label="关闭设置"
                onClick={closeSettings}
              >
                <X size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </header>
            <div className="settings-tabs" role="tablist" aria-label="设置分类">
              <button
                type="button"
                role="tab"
                aria-selected={settingsTab === "model"}
                className={`settings-tab${settingsTab === "model" ? " active" : ""}`}
                onClick={() => setSettingsTab("model")}
              >
                模型
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={settingsTab === "capabilities"}
                className={`settings-tab${settingsTab === "capabilities" ? " active" : ""}`}
                onClick={() => setSettingsTab("capabilities")}
              >
                能力
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={settingsTab === "instance"}
                className={`settings-tab${settingsTab === "instance" ? " active" : ""}`}
                onClick={() => setSettingsTab("instance")}
              >
                运行模式
              </button>
            </div>
            <div className="settings-drawer-body">
              {settingsTab === "model" ? (
                <SettingsApp embedded />
              ) : settingsTab === "capabilities" ? (
                <CapabilitiesApp embedded />
              ) : (
                <InstancePanel />
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
