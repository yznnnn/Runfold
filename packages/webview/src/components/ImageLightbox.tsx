import { createContext, useEffect } from "react";
import { createPortal } from "react-dom";
import { X, ZoomIn } from "lucide-react";

export interface ImagePreviewRequest {
  dataUrl: string;
  title?: string;
}

interface ImagePreviewContextValue {
  open: (request: ImagePreviewRequest) => void;
}

export const ImagePreviewContext = createContext<ImagePreviewContextValue>({ open: () => {} });

/** 图片大图预览弹窗：点击遮罩、关闭按钮或按 Esc 关闭 */
export function ImageLightbox({
  preview,
  onClose,
}: {
  preview: ImagePreviewRequest;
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
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={preview.title ? `图片预览：${preview.title}` : "图片预览"}
      onClick={onClose}
    >
      <button
        type="button"
        className="image-lightbox-close"
        title="关闭"
        aria-label="关闭"
        onClick={onClose}
      >
        <X size={16} strokeWidth={2} aria-hidden="true" />
      </button>
      <img
        className="image-lightbox-img"
        src={preview.dataUrl}
        alt={preview.title ?? "图片预览"}
        onClick={(event) => event.stopPropagation()}
      />
      {preview.title && <div className="image-lightbox-caption">{preview.title}</div>}
    </div>,
    document.body,
  );
}

/** 会话图片悬停时显示的「查看大图」提示（仅视觉反馈，随图片按钮一起触发点击预览） */
export function ImageHoverHint() {
  return (
    <span className="image-hover-hint" aria-hidden="true">
      <span className="image-hover-hint-mark">
        <ZoomIn size={12} strokeWidth={2} aria-hidden="true" />
        查看大图
      </span>
    </span>
  );
}
