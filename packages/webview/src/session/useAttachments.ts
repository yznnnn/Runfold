import { useRef, useState } from "react";
import type { ImageAttachment } from "@runfold/agent-core";
import { MAX_ATTACHMENTS, MAX_SOURCE_IMAGE_BYTES, normalizeImageFile } from "../image";

export interface SessionAttachments {
  items: ImageAttachment[];
  addFiles(files: File[]): Promise<void>;
  removeAt(index: number): void;
  clear(): void;
  /** 恢复一组附件（如提交被拒绝时还原草稿图片） */
  restore(items: ImageAttachment[]): void;
}

/** 输入区图片附件：数量/大小校验、浏览器端归一化与移除 */
export function useAttachments(onRejected: (message: string) => void): SessionAttachments {
  const [items, setItems] = useState<ImageAttachment[]>([]);
  const onRejectedRef = useRef(onRejected);
  onRejectedRef.current = onRejected;

  const addFiles = async (files: File[]) => {
    const imageFiles = files.filter(
      (file) => file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name),
    );
    if (imageFiles.length === 0) {
      return;
    }
    const rejected: string[] = [];
    const accepted: File[] = [];
    let remaining = MAX_ATTACHMENTS - items.length;
    for (const file of imageFiles) {
      if (file.size > MAX_SOURCE_IMAGE_BYTES) {
        rejected.push(
          `${file.name || "图片"} 超过 ${Math.round(MAX_SOURCE_IMAGE_BYTES / 1024 / 1024)}MB 限制`,
        );
        continue;
      }
      if (remaining <= 0) {
        rejected.push(`最多添加 ${MAX_ATTACHMENTS} 张图片`);
        break;
      }
      accepted.push(file);
      remaining -= 1;
    }
    const loaded: ImageAttachment[] = [];
    for (const file of accepted) {
      try {
        const normalized = await normalizeImageFile(file);
        loaded.push({
          dataUrl: normalized.dataUrl,
          ...(normalized.name ? { name: normalized.name } : {}),
          width: normalized.width,
          height: normalized.height,
        });
      } catch (error) {
        rejected.push(
          `${file.name || "图片"}：${error instanceof Error ? error.message : "读取失败"}`,
        );
      }
    }
    if (loaded.length > 0) {
      setItems((current) => [...current, ...loaded]);
    }
    if (rejected.length > 0) {
      onRejectedRef.current(rejected[0]!);
    }
  };

  const removeAt = (index: number) => {
    setItems((current) => current.filter((_, i) => i !== index));
  };

  const clear = () => {
    setItems([]);
  };

  const restore = (next: ImageAttachment[]) => {
    setItems(next.slice(0, MAX_ATTACHMENTS));
  };

  return { items, addFiles, removeAt, clear, restore };
}
