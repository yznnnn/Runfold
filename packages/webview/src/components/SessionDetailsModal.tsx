import { useEffect, useRef } from "react";
import { Info, ScrollText, X } from "lucide-react";
import type { SessionDetails } from "@native-agent/protocol";
import { FoldChevron } from "./FoldChevron";

interface SessionDetailsModalProps {
  details: SessionDetails | null;
  systemPrompt: string;
  onClose: () => void;
}

/** 会话详情弹窗：展示会话 ID、存储地址与系统提示词，点击遮罩、关闭按钮或按 Esc 关闭 */
export function SessionDetailsModal({ details, systemPrompt, onClose }: SessionDetailsModalProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    overlayRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div
      ref={overlayRef}
      className="details-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="会话详情"
      tabIndex={-1}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="details-modal">
        <div className="details-modal-header">
          <span className="details-modal-title">
            <Info size={14} strokeWidth={1.75} aria-hidden="true" />
            会话详情
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div className="details-body">
          {details ? (
            <dl className="details-list">
              <div className="details-row">
                <dt>会话 ID</dt>
                <dd>
                  <code>{details.sessionId}</code>
                </dd>
              </div>
              <div className="details-row">
                <dt>存储地址</dt>
                <dd>
                  <code className="details-path">{details.filePath}</code>
                </dd>
              </div>
              {!details.exists && (
                <div className="details-hint">会话尚未写入磁盘，将在发送首条消息后创建。</div>
              )}
            </dl>
          ) : (
            <div className="details-loading">加载中…</div>
          )}
          {systemPrompt && (
            <details className="fold-block details-system-prompt" open>
              <summary className="fold-summary">
                <FoldChevron />
                <ScrollText className="fold-icon" size={12} strokeWidth={1.75} aria-hidden="true" />
                <span className="fold-title">系统提示词</span>
              </summary>
              <div className="fold-body">
                <pre>{systemPrompt}</pre>
              </div>
            </details>
          )}
        </div>
      </div>
    </div>
  );
}
