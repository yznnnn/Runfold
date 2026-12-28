import { useEffect } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { UiToolCall } from "../state";
import { formatToolArgsDetail } from "../tools";

/** 工具执行详情弹层：完整展示原始参数 JSON 与未截断的结果 */
export function ToolDetailModal({ tool, onClose }: { tool: UiToolCall; onClose: () => void }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className="tool-detail-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${tool.name} 执行详情`}
      onClick={onClose}
    >
      <div className="tool-detail-modal" onClick={(event) => event.stopPropagation()}>
        <div className="tool-detail-head">
          <span className="tool-detail-title">{tool.name} · 执行详情</span>
          <button
            type="button"
            className="tool-detail-close"
            title="关闭"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div className="tool-detail-body">
          <div className="tool-detail-section">
            <div className="tool-detail-label">参数</div>
            <pre>{formatToolArgsDetail(tool.argsText)}</pre>
          </div>
          <div className="tool-detail-section">
            <div className="tool-detail-label">结果</div>
            <pre>{tool.result && tool.result.length > 0 ? tool.result : "（无结果）"}</pre>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
