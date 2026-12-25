import {
  MAX_IMAGE_DIMENSION,
  parseImageDataUrl,
  readImageDimensions,
  readJpegOrientation,
  sniffImageMime,
  type ImageMime,
} from "@native-agent/agent-core/image";
import type { ImageAttachment } from "@native-agent/agent-core/types";

export const MAX_ATTACHMENTS = 4;
export const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 1568;
export const MAX_OUTPUT_IMAGE_BYTES = 1024 * 1024;

const JPEG_QUALITIES = [0.92, 0.84, 0.76, 0.68, 0.6, 0.52, 0.45];
const SCALE_ROUNDS = 4;
const SCALE_FACTOR = 0.8;
const MIN_EDGE_AFTER_SCALE = 320;
const CACHE_LIMIT = 32;

export interface NormalizedImage extends ImageAttachment {
  width: number;
  height: number;
  /** 归一化前的原始字节数 */
  originalBytes: number;
  /** 是否经过缩放/重编码（原图符合限制时为 false） */
  compressed: boolean;
  mime: ImageMime;
}

/** 仅用于会话内去重缓存的非加密哈希，碰撞时最多导致复用缓存，不影响正确性 */
function hashBytes(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    const value = bytes[i]!;
    h1 = Math.imul(h1 ^ value, 0x01000193);
    h2 = Math.imul(h2 ^ value, 0x85ebca6b);
  }
  return `${bytes.length}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  return bytes.slice().buffer as ArrayBuffer;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("读取图片失败"));
      }
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error("图片编码失败"));
        }
      },
      type,
      quality,
    );
  });
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

/** 解码图片并应用 EXIF 方向（createImageBitmap 的 from-image 会按 Orientation 旋转） */
async function decodeImage(bytes: Uint8Array, mime: ImageMime): Promise<DecodedImage> {
  const blob = new Blob([toArrayBuffer(bytes)], { type: mime });
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
    };
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("图片解码失败"));
      element.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function drawToCanvas(
  decoded: DecodedImage,
  width: number,
  height: number,
  background: "white" | "transparent",
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("无法创建画布");
  }
  if (background === "white") {
    // JPEG 不支持透明通道，透明区域垫白底避免变黑
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(decoded.source, 0, 0, width, height);
  return canvas;
}

const normalizedCache = new Map<string, NormalizedImage>();

function rememberNormalized(key: string, image: NormalizedImage): void {
  normalizedCache.delete(key);
  normalizedCache.set(key, image);
  while (normalizedCache.size > CACHE_LIMIT) {
    const oldest = normalizedCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    normalizedCache.delete(oldest);
  }
}

/**
 * 图片入站归一化：
 * 1. 按文件头字节识别真实格式；2. 已符合限制（长边 ≤1568px、≤1MB、无 EXIF 旋转）的原图直接透传；
 * 3. 否则按 EXIF 方向重绘（透明垫白），PNG 优先尝试无损编码，其余走 JPEG 质量阶梯 + 尺寸阶梯压到 1MB 以内；
 * 4. 相同内容的图片命中内存缓存，不重复编码。
 */
export async function normalizeImageBlob(blob: Blob, name?: string): Promise<NormalizedImage> {
  if (blob.size === 0) {
    throw new Error("图片内容为空");
  }
  if (blob.size > MAX_SOURCE_IMAGE_BYTES) {
    throw new Error(
      `超过 ${Math.round(MAX_SOURCE_IMAGE_BYTES / 1024 / 1024)}MB 限制`,
    );
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mime = sniffImageMime(bytes);
  if (!mime) {
    throw new Error("不支持的图片格式（仅支持 PNG、JPEG、WebP、GIF）");
  }

  const cacheKey = hashBytes(bytes);
  const cached = normalizedCache.get(cacheKey);
  if (cached) {
    normalizedCache.delete(cacheKey);
    normalizedCache.set(cacheKey, cached);
    return { ...cached, ...(name ? { name } : {}) };
  }

  const dims = readImageDimensions(bytes);
  if (dims && (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION)) {
    throw new Error(
      `图片尺寸过大（${dims.width}×${dims.height}），请先缩小到 ${MAX_IMAGE_DIMENSION}px 以内`,
    );
  }
  const orientation = mime === "image/jpeg" ? readJpegOrientation(bytes) : 1;
  if (
    dims &&
    dims.width <= MAX_IMAGE_EDGE &&
    dims.height <= MAX_IMAGE_EDGE &&
    orientation === 1 &&
    bytes.length <= MAX_OUTPUT_IMAGE_BYTES
  ) {
    const dataUrl = await blobToDataUrl(new Blob([toArrayBuffer(bytes)], { type: mime }));
    const result: NormalizedImage = {
      dataUrl,
      ...(name ? { name } : {}),
      width: dims.width,
      height: dims.height,
      originalBytes: bytes.length,
      compressed: false,
      mime,
    };
    rememberNormalized(cacheKey, result);
    return result;
  }

  const decoded = await decodeImage(bytes, mime);
  try {
    const sourceWidth = decoded.width;
    const sourceHeight = decoded.height;
    const initialScale = Math.min(1, MAX_IMAGE_EDGE / Math.max(sourceWidth, sourceHeight));
    let targetWidth = Math.max(1, Math.round(sourceWidth * initialScale));
    let targetHeight = Math.max(1, Math.round(sourceHeight * initialScale));

    if (mime === "image/png") {
      const canvas = drawToCanvas(decoded, targetWidth, targetHeight, "transparent");
      try {
        const png = await canvasToBlob(canvas, "image/png");
        if (png.size <= MAX_OUTPUT_IMAGE_BYTES) {
          const dataUrl = await blobToDataUrl(png);
          const result: NormalizedImage = {
            dataUrl,
            ...(name ? { name } : {}),
            width: targetWidth,
            height: targetHeight,
            originalBytes: bytes.length,
            compressed: true,
            mime: "image/png",
          };
          rememberNormalized(cacheKey, result);
          return result;
        }
      } catch {
        // PNG 编码失败时继续走 JPEG 质量阶梯
      }
    }

    let smallest: { blob: Blob; width: number; height: number } | null = null;
    for (let round = 0; round < SCALE_ROUNDS; round += 1) {
      const canvas = drawToCanvas(decoded, targetWidth, targetHeight, "white");
      for (const quality of JPEG_QUALITIES) {
        const jpeg = await canvasToBlob(canvas, "image/jpeg", quality);
        if (!smallest || jpeg.size < smallest.blob.size) {
          smallest = { blob: jpeg, width: targetWidth, height: targetHeight };
        }
        if (jpeg.size <= MAX_OUTPUT_IMAGE_BYTES) {
          const dataUrl = await blobToDataUrl(jpeg);
          const result: NormalizedImage = {
            dataUrl,
            ...(name ? { name } : {}),
            width: targetWidth,
            height: targetHeight,
            originalBytes: bytes.length,
            compressed: true,
            mime: "image/jpeg",
          };
          rememberNormalized(cacheKey, result);
          return result;
        }
      }
      if (Math.max(targetWidth, targetHeight) <= MIN_EDGE_AFTER_SCALE) {
        break;
      }
      targetWidth = Math.max(1, Math.round(targetWidth * SCALE_FACTOR));
      targetHeight = Math.max(1, Math.round(targetHeight * SCALE_FACTOR));
    }

    if (smallest) {
      const dataUrl = await blobToDataUrl(smallest.blob);
      const result: NormalizedImage = {
        dataUrl,
        ...(name ? { name } : {}),
        width: smallest.width,
        height: smallest.height,
        originalBytes: bytes.length,
        compressed: true,
        mime: "image/jpeg",
      };
      rememberNormalized(cacheKey, result);
      return result;
    }
    throw new Error("图片压缩失败");
  } finally {
    decoded.close();
  }
}

export function normalizeImageFile(file: File): Promise<NormalizedImage> {
  return normalizeImageBlob(file, file.name || undefined);
}

/** 供扩展端工具（read_file 读取图片）经 Webview 复用同一套 canvas 压缩管线 */
export async function normalizeImageFromDataUrl(
  dataUrl: string,
  name?: string,
): Promise<NormalizedImage> {
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed) {
    throw new Error("无效的图片数据");
  }
  const binary = atob(parsed.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return normalizeImageBlob(
    new Blob([toArrayBuffer(bytes)], { type: parsed.mime }),
    name,
  );
}
