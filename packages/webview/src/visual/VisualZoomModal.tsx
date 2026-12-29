import { useEffect } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

/** 图形全屏放大弹窗：展示已缓存的静态矢量快照，点击遮罩或按 Esc 关闭 */
export function VisualZoomModal({
  label,
  snapshotHtml,
  onClose,
}: {
  label: string;
  snapshotHtml: string;
  onClose: () => void;
}) {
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
      className="visual-zoom-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${label} 图形放大查看`}
      onClick={onClose}
    >
      <div className="visual-zoom-dialog" onClick={(event) => event.stopPropagation()}>
        <div className="visual-zoom-header">
          <span className="visual-zoom-title">{label}</span>
          <button
            type="button"
            className="visual-zoom-close"
            title="关闭"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div className="visual-zoom-body" dangerouslySetInnerHTML={{ __html: snapshotHtml }} />
      </div>
    </div>,
    document.body,
  );
}
