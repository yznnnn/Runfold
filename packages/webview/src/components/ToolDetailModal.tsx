import { X } from "lucide-react";
import type { UiToolCall } from "../state";
import { formatToolArgsDetail } from "../tools";
import { Modal } from "../ui/Modal";

/** 工具执行详情弹层：完整展示原始参数 JSON 与未截断的结果 */
export function ToolDetailModal({ tool, onClose }: { tool: UiToolCall; onClose: () => void }) {
  return (
    <Modal
      className="tool-detail-overlay"
      ariaLabel={`${tool.name} 执行详情`}
      onClose={onClose}
    >
      <div className="tool-detail-modal">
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
    </Modal>
  );
}
