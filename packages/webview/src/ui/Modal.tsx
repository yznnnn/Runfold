import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ModalStack } from "./modal-stack";

const stack = new ModalStack();
let keydownAttached = false;

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Escape") {
    return;
  }
  if (stack.handleEscape()) {
    event.preventDefault();
  }
}

function registerModal(entry: Parameters<ModalStack["push"]>[0]): () => void {
  const remove = stack.push(entry);
  if (!keydownAttached && typeof window !== "undefined") {
    window.addEventListener("keydown", onWindowKeyDown);
    keydownAttached = true;
  }
  return () => {
    remove();
    if (stack.size() === 0 && keydownAttached && typeof window !== "undefined") {
      window.removeEventListener("keydown", onWindowKeyDown);
      keydownAttached = false;
    }
  };
}

export interface ModalProps {
  className: string;
  onClose: () => void;
  ariaLabel?: string;
  labelledBy?: string;
  role?: string;
  tabIndex?: number;
  portal?: boolean;
  closeOnEscape?: boolean;
  closeOnBackdrop?: boolean;
  backdropEvent?: "click" | "mousedown";
  strictBackdropTarget?: boolean;
  focusOnMount?: boolean;
  children: ReactNode;
}

/**
 * 通用模态弹窗外壳：统一 portal（可选）、点击/按下遮罩关闭、Esc 只关闭栈顶弹层与挂载聚焦。
 * 只负责壳，不约束内部卡片 DOM 与样式类名。
 */
export function Modal({
  className,
  onClose,
  ariaLabel,
  labelledBy,
  role = "dialog",
  tabIndex,
  portal = true,
  closeOnEscape = true,
  closeOnBackdrop = true,
  backdropEvent = "click",
  strictBackdropTarget = true,
  focusOnMount = false,
  children,
}: ModalProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeOnEscapeRef = useRef(closeOnEscape);
  closeOnEscapeRef.current = closeOnEscape;
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol("modal");
  }

  useEffect(() => {
    const token = tokenRef.current!;
    return registerModal({
      id: token,
      get closeOnEscape() {
        return closeOnEscapeRef.current;
      },
      onEscape: () => onCloseRef.current(),
    });
  }, []);

  useEffect(() => {
    if (focusOnMount) {
      overlayRef.current?.focus({ preventScroll: true });
    }
  }, [focusOnMount]);

  const handleBackdrop = (event: { target: EventTarget | null; currentTarget: HTMLDivElement }) => {
    if (!closeOnBackdrop) {
      return;
    }
    if (strictBackdropTarget && event.target !== event.currentTarget) {
      return;
    }
    onCloseRef.current();
  };

  const content = (
    <div
      ref={overlayRef}
      className={className}
      role={role}
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      tabIndex={tabIndex}
      onClick={backdropEvent === "click" ? handleBackdrop : undefined}
      onMouseDown={backdropEvent === "mousedown" ? handleBackdrop : undefined}
    >
      {children}
    </div>
  );

  return portal ? createPortal(content, document.body) : content;
}
