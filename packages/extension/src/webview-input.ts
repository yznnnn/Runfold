import {
  MAX_IMAGE_DIMENSION,
  parseImageDataUrl,
  readImageDimensions,
  sniffImageMime,
  type ImageAttachment,
  type UserQuestionAnswer,
  type UserQuestionResponse,
} from "@native-agent/agent-core";

const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_DATA_URL_LENGTH = 8 * 1024 * 1024;

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

/**
 * 校验单张图片附件：按文件头字节识别真实格式（不信任声明的 MIME），
 * 重写规范 data URL，并补齐归一化后的尺寸信息。
 */
export function normalizeImageAttachment(
  raw: unknown,
  fallbackName?: string,
): ImageAttachment | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const dataUrl = record.dataUrl;
  if (typeof dataUrl !== "string" || dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
    return null;
  }
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed) {
    return null;
  }
  const bytes = Buffer.from(parsed.base64, "base64");
  if (bytes.length === 0) {
    return null;
  }
  const mime = sniffImageMime(bytes);
  if (!mime) {
    return null;
  }
  const dims = readImageDimensions(bytes);
  if (dims && (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION)) {
    return null;
  }
  const width = positiveInt(record.width) ?? dims?.width;
  const height = positiveInt(record.height) ?? dims?.height;
  const rawName = typeof record.name === "string" && record.name ? record.name : fallbackName;
  return {
    dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
    ...(rawName ? { name: rawName.slice(0, 120) } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/** 校验 Webview 传入的图片列表，逐张验真并限制单条消息图片数量 */
export function normalizeImages(raw: unknown): ImageAttachment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const images: ImageAttachment[] = [];
  for (const item of raw) {
    const image = normalizeImageAttachment(item);
    if (!image) {
      continue;
    }
    images.push(image);
    if (images.length >= MAX_IMAGES_PER_MESSAGE) {
      break;
    }
  }
  return images;
}

/** 校验 Webview 返回的 ask_user 回答结构 */
export function normalizeQuestionResponse(raw: unknown): UserQuestionResponse {
  if (!raw || typeof raw !== "object") {
    return { status: "declined" };
  }
  const record = raw as Record<string, unknown>;
  const status =
    record.status === "answered" || record.status === "cancelled" || record.status === "declined"
      ? record.status
      : "declined";
  if (status !== "answered") {
    return { status };
  }
  const answers: UserQuestionAnswer[] = [];
  if (Array.isArray(record.answers)) {
    for (const item of record.answers) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id) {
        continue;
      }
      const selected = Array.isArray(entry.selected)
        ? entry.selected.filter(
            (value): value is string => typeof value === "string" && value.length > 0,
          )
        : [];
      const custom =
        typeof entry.custom === "string" && entry.custom.trim()
          ? entry.custom.trim().slice(0, 2000)
          : undefined;
      answers.push({ id, selected, ...(custom ? { custom } : {}) });
    }
  }
  return { status: "answered", answers };
}
