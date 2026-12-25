import { useEffect, useState } from "react";
import type { ExtensionToWebviewMessage } from "@native-agent/agent-core/types";
import type { SessionSummary } from "@native-agent/agent-core/session-log";
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { SessionHistoryPanel } from "../components/SessionHistoryPanel";
import { vscode } from "../vscodeApi";

export function HistoryApp() {
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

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
    </div>
  );
}
