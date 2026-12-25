import { useRef, useState } from "react";
import { createPortal } from "react-dom";

/** 带悬停明细的用量片段；tooltip 通过 portal 挂到 body，避免被透明/滚动容器裁切 */
export function UsageTip({ text, tip }: { text: string; tip: string }) {
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const show = (): void => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    const halfWidth = 140;
    const left = Math.min(
      Math.max(rect.left + rect.width / 2, halfWidth + 8),
      window.innerWidth - halfWidth - 8,
    );
    setPosition({ left, top: rect.top - 6 });
  };
  return (
    <span
      ref={anchorRef}
      className="usage-tip"
      onMouseEnter={show}
      onMouseLeave={() => setPosition(null)}
    >
      {text}
      {position &&
        createPortal(
          <span
            className="usage-tooltip"
            style={{ left: position.left, top: position.top }}
            role="tooltip"
          >
            {tip}
          </span>,
          document.body,
        )}
    </span>
  );
}
