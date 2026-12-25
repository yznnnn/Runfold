

export interface NoticeState {
  level: "info" | "error";
  message: string;
}

export function NoticeBanner({
  notice,
  onClose,
}: {
  notice: NoticeState | null;
  onClose: () => void;
}) {
  if (!notice) {
    return null;
  }
  return (
    <div className={`notice notice-${notice.level}`}>
      <span>{notice.message}</span>
      <button className="notice-close" onClick={onClose}>
        关闭
      </button>
    </div>
  );
}
