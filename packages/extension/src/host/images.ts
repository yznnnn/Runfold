import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  MAX_IMAGE_DIMENSION,
  readImageDimensions,
  sniffImageMime,
} from "@native-agent/agent-core/image";
import type { ImageAttachment, ReadImageResult } from "@native-agent/agent-core/types";
import { resolveWorkspacePath } from "./files";

const MAX_IMAGE_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_LENGTH = 8 * 1024 * 1024;

export interface ImageReadOptions {
  workspaceRoot: string;
  /** 归一化图片（缩放/转码/去 EXIF），由宿主通过与 Webview 共用的压缩管线实现 */
  imageNormalizer?: (dataUrl: string, name: string) => Promise<ImageAttachment | null>;
  log(line: string): void;
}

export async function readWorkspaceImage(
  filePath: string,
  options: ImageReadOptions,
): Promise<ReadImageResult> {
  const absolute = resolveWorkspacePath(options.workspaceRoot, filePath);
  const stat = await fs.stat(absolute);
  if (stat.isDirectory()) {
    throw new Error(`不能读取目录：${filePath}`);
  }
  if (stat.size > MAX_IMAGE_SOURCE_BYTES) {
    throw new Error(
      `图片过大（${Math.round(stat.size / 1024 / 1024)} MB），上限 ${MAX_IMAGE_SOURCE_BYTES / 1024 / 1024} MB`,
    );
  }
  const bytes = await fs.readFile(absolute);
  const mime = sniffImageMime(bytes);
  if (!mime) {
    throw new Error(`不是受支持的图片格式：${filePath}（仅支持 PNG、JPEG、WebP、GIF）`);
  }
  const dims = readImageDimensions(bytes);
  if (dims && (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION)) {
    throw new Error(
      `图片尺寸过大（${dims.width}×${dims.height}），请先缩小到 ${MAX_IMAGE_DIMENSION}px 以内`,
    );
  }
  const name = path.basename(absolute);
  const originalDataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
  let attachment: ImageAttachment | null = null;
  if (options.imageNormalizer) {
    try {
      attachment = await options.imageNormalizer(originalDataUrl, name);
    } catch (error) {
      options.log(
        `[image] 归一化 ${filePath} 失败，将按原图发送：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!attachment) {
    if (originalDataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
      throw new Error(
        `图片过大（${Math.round(bytes.length / 1024 / 1024)} MB）且无法压缩，请缩小图片后重试`,
      );
    }
    attachment = {
      dataUrl: originalDataUrl,
      name,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
  }
  const width = attachment.width ?? dims?.width;
  const height = attachment.height ?? dims?.height;
  return {
    mime,
    bytes: bytes.length,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    attachment,
  };
}
