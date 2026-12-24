export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** 单边像素上限：超过该尺寸的图片拒绝处理，避免解码占用过多内存（与主流视觉模型 8000px 上限一致） */
export const MAX_IMAGE_DIMENSION = 8000;

export interface ImageDimensions {
  width: number;
  height: number;
}

const DATA_URL_PATTERN = /^data:([^;]+);base64,([\s\S]+)$/i;

/** 按文件头字节识别图片真实格式，不信任文件名或 data URL 声明的 MIME */
export function sniffImageMime(bytes: Uint8Array): ImageMime | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
  );
}

/** 读取 JPEG EXIF Orientation（1 表示无需旋转）；解析失败按 1 处理 */
export function readJpegOrientation(bytes: Uint8Array): number {
  if (sniffImageMime(bytes) !== "image/jpeg" || bytes.length < 4) {
    return 1;
  }
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      break;
    }
    let marker = bytes[offset + 1]!;
    // 跳过填充的 0xFF 字节
    let markerOffset = offset + 1;
    while (marker === 0xff && markerOffset + 1 < bytes.length) {
      markerOffset += 1;
      marker = bytes[markerOffset]!;
    }
    offset = markerOffset + 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) {
      break;
    }
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      break;
    }
    if (marker === 0xe1) {
      const exifHeader = "Exif\u0000\u0000";
      const start = offset + 2;
      if (start + 6 <= bytes.length && String.fromCharCode(...bytes.subarray(start, start + 6)) === exifHeader) {
        const tiff = start + 6;
        if (tiff + 8 > bytes.length) {
          return 1;
        }
        const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
        const bigEndian = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
        if (!littleEndian && !bigEndian) {
          return 1;
        }
        const read16 = (at: number): number =>
          littleEndian ? readUint16LE(bytes, at) : readUint16BE(bytes, at);
        const read32 = (at: number): number =>
          littleEndian
            ? ((bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0)
            : readUint32BE(bytes, at);
        const ifdOffset = read32(tiff + 4);
        const ifd = tiff + ifdOffset;
        if (ifd + 2 > bytes.length) {
          return 1;
        }
        const entries = read16(ifd);
        for (let i = 0; i < entries; i += 1) {
          const entry = ifd + 2 + i * 12;
          if (entry + 12 > bytes.length) {
            break;
          }
          if (read16(entry) === 0x0112) {
            const value = read16(entry + 8);
            return value >= 1 && value <= 8 ? value : 1;
          }
        }
        return 1;
      }
    }
    offset += segmentLength;
  }
  return 1;
}

function readJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      break;
    }
    let marker = bytes[offset + 1]!;
    let markerOffset = offset + 1;
    while (marker === 0xff && markerOffset + 1 < bytes.length) {
      markerOffset += 1;
      marker = bytes[markerOffset]!;
    }
    offset = markerOffset + 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) {
      break;
    }
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      break;
    }
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 7 <= bytes.length) {
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (width > 0 && height > 0) {
        return { width, height };
      }
      return null;
    }
    offset += segmentLength;
  }
  return null;
}

function readWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 30) {
    return null;
  }
  const fourcc = String.fromCharCode(...bytes.subarray(12, 16));
  if (fourcc === "VP8X") {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return { width, height };
  }
  if (fourcc === "VP8 ") {
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    const width = readUint16LE(bytes, 26) & 0x3fff;
    const height = readUint16LE(bytes, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (fourcc === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) {
      return null;
    }
    const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return null;
}

/** 读取图片像素尺寸（JPEG 已按 EXIF Orientation 折算为显示方向） */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const mime = sniffImageMime(bytes);
  if (!mime) {
    return null;
  }
  let dims: ImageDimensions | null = null;
  if (mime === "image/png") {
    if (bytes.length >= 24) {
      const width = readUint32BE(bytes, 16);
      const height = readUint32BE(bytes, 20);
      if (width > 0 && height > 0) {
        dims = { width, height };
      }
    }
  } else if (mime === "image/gif") {
    if (bytes.length >= 10) {
      const width = readUint16LE(bytes, 6);
      const height = readUint16LE(bytes, 8);
      if (width > 0 && height > 0) {
        dims = { width, height };
      }
    }
  } else if (mime === "image/webp") {
    dims = readWebpDimensions(bytes);
  } else {
    dims = readJpegDimensions(bytes);
    if (dims) {
      const orientation = readJpegOrientation(bytes);
      if (orientation >= 5 && orientation <= 8) {
        dims = { width: dims.height, height: dims.width };
      }
    }
  }
  return dims;
}

/** 按 Anthropic 视觉分块口径（28×28 像素/patch）粗略估算图片 token */
export function estimateImageTokens(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 0;
  }
  return Math.ceil(width / 28) * Math.ceil(height / 28);
}

/** 解析 data:image/...;base64,... 结构；不校验内容 */
export function parseImageDataUrl(dataUrl: string): { mime: string; base64: string } | null {
  const match = DATA_URL_PATTERN.exec(dataUrl);
  if (!match) {
    return null;
  }
  const mime = match[1]!.trim().toLowerCase();
  const base64 = match[2]!.replace(/\s+/g, "");
  if (!mime.startsWith("image/") || !base64) {
    return null;
  }
  return { mime, base64 };
}

export interface ToolImageEntry {
  toolName: string;
  path?: string;
  imageCount: number;
}

/** read_file 等工具返回图片时，追加给模型的说明文本（图片本体放在同一条消息的 images 中） */
export function buildToolImageMessageContent(entries: ToolImageEntry[]): string {
  const lines = entries.map(
    (entry) =>
      `- ${entry.toolName}${entry.path ? `（${entry.path}）` : ""}：${entry.imageCount} 张`,
  );
  return `以下是工具返回的图片内容：\n${lines.join("\n")}`;
}
