import type { ChatMessage } from "../shared/messages.ts";
import type { ImageAttachment } from "../shared/model.ts";

/** 回传给模型的历史图片上限：只保留最近 N 张原图，更早的替换为文本占位 */
export const DEFAULT_MAX_CONTEXT_IMAGES = 4;

export interface ImageGovernanceOptions {
  /** 当前模型是否支持图片输入 */
  supportsVision: boolean;
  /** 回传给模型的历史图片上限 */
  maxContextImages: number;
}

export interface ImageGovernanceResult {
  /** 图片治理后的请求消息（未修改的消息保持原引用） */
  messages: ChatMessage[];
  /** 每条被省略图片的消息对应的省略张数，用于统计与观测 */
  omittedImagesByMessage: Map<ChatMessage, number>;
}

function withImageNote(content: string, note: string): string {
  return content ? `${content}\n\n${note}` : note;
}

/** 生成被省略图片的轻量元信息摘要（文件名与尺寸），作为历史图片占位文本的一部分 */
function summarizeImages(images: ImageAttachment[]): string {
  const items = images.slice(0, 3).map((image) => {
    const name = image.name || "图片";
    const dims = image.width && image.height ? ` ${image.width}×${image.height}` : "";
    return `${name}${dims}`;
  });
  const suffix = images.length > 3 ? ` 等 ${images.length} 张` : "";
  return `${items.join("、")}${suffix}`;
}

/**
 * 图片上下文治理：
 * - 模型不支持视觉时，移除全部图片并追加文本占位；
 * - 支持视觉时，从最新消息向前只保留最近 maxContextImages 张原图，更早的图片替换为文本占位。
 * 不修改传入的 messages，切换模型或配置后可立即恢复。
 */
export function applyImageGovernance(
  messages: readonly ChatMessage[],
  options: ImageGovernanceOptions,
): ImageGovernanceResult {
  const { supportsVision, maxContextImages } = options;
  const requests: ChatMessage[] = new Array(messages.length);
  const omittedImagesByMessage = new Map<ChatMessage, number>();
  let remainingImages = maxContextImages;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    const images = message.images;
    if (!images || images.length === 0) {
      requests[i] = message;
      continue;
    }
    if (!supportsVision) {
      const rest: ChatMessage = { ...message };
      delete rest.images;
      const next: ChatMessage = {
        ...rest,
        content: withImageNote(
          message.content,
          `[图片已省略：当前模型未启用视觉输入，本消息共 ${images.length} 张（${summarizeImages(images)}）]`,
        ),
      };
      omittedImagesByMessage.set(next, images.length);
      requests[i] = next;
      continue;
    }
    const keepCount = Math.min(remainingImages, images.length);
    remainingImages -= keepCount;
    if (keepCount === images.length) {
      requests[i] = message;
      continue;
    }
    const omitted = images.length - keepCount;
    const kept = keepCount > 0 ? images.slice(images.length - keepCount) : [];
    const rest: ChatMessage = { ...message };
    delete rest.images;
    const omittedImages = images.slice(0, omitted);
    const note =
      keepCount > 0
        ? `[图片已省略：本消息共 ${images.length} 张，已省略较早的 ${omitted} 张（${summarizeImages(omittedImages)}）；仅保留最近 ${maxContextImages} 张原图]`
        : `[图片已省略：共 ${images.length} 张（${summarizeImages(omittedImages)}）；仅保留最近 ${maxContextImages} 张原图]`;
    const next: ChatMessage = {
      ...rest,
      content: withImageNote(message.content, note),
      ...(kept.length > 0 ? { images: kept } : {}),
    };
    omittedImagesByMessage.set(next, omitted);
    requests[i] = next;
  }
  return { messages: requests, omittedImagesByMessage };
}
