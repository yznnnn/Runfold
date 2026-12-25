import { Check, History, Pencil, Trash2, X } from "lucide-react";
import type { SessionSummary } from "@native-agent/agent-core/session-log";
import { formatSessionTime } from "../format";

interface SessionHistoryPanelProps {
  sessions: SessionSummary[];
  activeId: string | null;
  openIds: string[];
  busy: boolean;
  editingId: string | null;
  editingTitle: string;
  confirmDeleteId: string | null;
  onLoad: (id: string) => void;
  onStartRename: (session: SessionSummary) => void;
  onEditingTitleChange: (title: string) => void;
  onSubmitRename: (id: string) => void;
  onCancelRename: () => void;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
}

export function SessionHistoryPanel({
  sessions,
  activeId,
  openIds,
  busy,
  editingId,
  editingTitle,
  confirmDeleteId,
  onLoad,
  onStartRename,
  onEditingTitleChange,
  onSubmitRename,
  onCancelRename,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: SessionHistoryPanelProps) {
  return (
    <div className="history-panel">
      {sessions.length === 0 && (
        <div className="history-empty">
          <History size={18} strokeWidth={1.5} aria-hidden="true" />
          <span>暂无历史会话，点击标题栏 + 新建会话</span>
        </div>
      )}
      {sessions.map((session) => {
        const isActive = session.id === activeId;
        const isOpen = openIds.includes(session.id);
        const isEditing = editingId === session.id;
        const isConfirming = confirmDeleteId === session.id;
        return (
          <div
            key={session.id}
            className={`history-item${isActive ? " active" : ""}${busy ? " busy" : ""}`}
          >
            {isEditing ? (
              <form
                className="history-edit"
                onSubmit={(event) => {
                  event.preventDefault();
                  onSubmitRename(session.id);
                }}
              >
                <input
                  autoFocus
                  value={editingTitle}
                  maxLength={40}
                  onChange={(event) => onEditingTitleChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      onCancelRename();
                    }
                  }}
                  aria-label="会话标题"
                />
                <button
                  type="submit"
                  className="history-action"
                  title="保存"
                  aria-label="保存"
                  disabled={!editingTitle.trim()}
                >
                  <Check size={12} strokeWidth={2} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="history-action"
                  title="取消"
                  aria-label="取消"
                  onClick={onCancelRename}
                >
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              </form>
            ) : isConfirming ? (
              <>
                <span className="history-confirm-label">删除该会话？</span>
                <div className="history-confirm-actions">
                  <button
                    type="button"
                    className="history-confirm-delete"
                    onClick={() => onConfirmDelete(session.id)}
                  >
                    删除
                  </button>
                  <button
                    type="button"
                    className="history-confirm-cancel"
                    onClick={onCancelDelete}
                  >
                    取消
                  </button>
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="history-main"
                  disabled={busy}
                  onClick={() => onLoad(session.id)}
                  title={session.title}
                >
                  <span className="history-title-row">
                    {isOpen && <span className="history-open-dot" title="已在标签页打开" />}
                    <span className="history-title">{session.title}</span>
                  </span>
                  <span className="history-meta">
                    {formatSessionTime(session.updatedAt)} · {session.stepCount} 步
                    {session.model ? ` · ${session.model}` : ""}
                  </span>
                </button>
                <div className="history-actions">
                  <button
                    type="button"
                    className="history-action"
                    title="重命名"
                    aria-label="重命名"
                    disabled={busy}
                    onClick={() => onStartRename(session)}
                  >
                    <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="history-action danger"
                    title="删除"
                    aria-label="删除"
                    disabled={busy}
                    onClick={() => onRequestDelete(session.id)}
                  >
                    <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
