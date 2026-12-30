import type { McpCallToolResult } from "../mcp/stdio-client.ts";

export interface DesktopFrameGeometry {
  /** 解码后图片真实像素宽 */
  imageWidth: number;
  /** 解码后图片真实像素高 */
  imageHeight: number;
  /** 桌面原生坐标空间宽（驱动 screen_width） */
  screenWidth: number;
  /** 桌面原生坐标空间高（驱动 screen_height） */
  screenHeight: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 纯 Node 读取 JPEG SOF / PNG IHDR 的真实像素尺寸（避免信任文本标签或前端猜测） */
export function readImageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      while (i < bytes.length && bytes[i] === 0xff) {
        i += 1;
      }
      const marker = bytes[i];
      i += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (marker === 0xd9 || marker === 0xda || i + 2 > bytes.length) {
        break;
      }
      const segmentLength = (bytes[i] << 8) | bytes[i + 1];
      if (segmentLength < 2) {
        break;
      }
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof) {
        const height = (bytes[i + 3] << 8) | bytes[i + 4];
        const width = (bytes[i + 5] << 8) | bytes[i + 6];
        return width > 0 && height > 0 ? { width, height } : undefined;
      }
      i += segmentLength;
    }
  }
  return undefined;
}

export interface DesktopObservationInfo {
  imageBase64?: string;
  mime: string;
  geometry?: DesktopFrameGeometry;
  captureId?: string;
}

/** 从 get_desktop_state 结果中提取真实图片像素尺寸、屏幕尺寸与 capture_id */
export function parseDesktopObservation(result: McpCallToolResult): DesktopObservationInfo {
  const content = Array.isArray(result.content) ? result.content : [];
  let imageBase64: string | undefined;
  let mime = "image/png";
  const textParts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type === "image" && typeof item.data === "string") {
      imageBase64 = item.data;
      if (typeof item.mimeType === "string") mime = item.mimeType;
    } else if (item.type === "text" && typeof item.text === "string") {
      textParts.push(item.text);
    }
  }
  const sc = isRecord(result.structuredContent) ? result.structuredContent : {};
  const text = textParts.join("\n");
  const textMatch = /Desktop screenshot (\d+)x(\d+)(?:\s*\(screen (\d+)x(\d+)\))?/.exec(text);
  const byteDims = imageBase64 ? readImageDimensions(Buffer.from(imageBase64, "base64")) : undefined;
  let imageWidth = byteDims?.width;
  let imageHeight = byteDims?.height;
  if (!imageBase64 || !imageWidth || !imageHeight) {
    imageWidth = imageWidth ?? positiveInt(sc.screenshot_width) ?? (textMatch ? Number(textMatch[1]) : undefined);
    imageHeight = imageHeight ?? positiveInt(sc.screenshot_height) ?? (textMatch ? Number(textMatch[2]) : undefined);
  }
  const screenWidth =
    positiveInt(sc.screen_width) ?? (textMatch?.[3] ? Number(textMatch[3]) : undefined) ?? imageWidth;
  const screenHeight =
    positiveInt(sc.screen_height) ?? (textMatch?.[4] ? Number(textMatch[4]) : undefined) ?? imageHeight;
  const captureId =
    typeof sc.capture_id === "string" && sc.capture_id
      ? sc.capture_id
      : text.match(/capture_id=(\S+)/)?.[1];
  return {
    ...(imageBase64 ? { imageBase64 } : {}),
    mime,
    ...(imageWidth && imageHeight && screenWidth && screenHeight
      ? { geometry: { imageWidth, imageHeight, screenWidth, screenHeight } }
      : {}),
    ...(captureId ? { captureId } : {}),
  };
}

/** 把 Webview 回传的帧图片像素坐标换算为桌面原生像素坐标（前端不做任何 DPI/缩放乘法） */
export function imageToDesktopPoint(
  x: number,
  y: number,
  geometry: DesktopFrameGeometry,
): { x: number; y: number } {
  const clampedX = Math.max(0, Math.min(geometry.imageWidth, x));
  const clampedY = Math.max(0, Math.min(geometry.imageHeight, y));
  return {
    x: Math.round((clampedX * geometry.screenWidth) / geometry.imageWidth),
    y: Math.round((clampedY * geometry.screenHeight) / geometry.imageHeight),
  };
}

/** 把桌面原生像素坐标换算为投影帧图片像素坐标（用于动作光圈位置提示） */
export function desktopToImagePoint(
  x: number,
  y: number,
  geometry: DesktopFrameGeometry,
): { x: number; y: number } {
  return {
    x: (x * geometry.imageWidth) / geometry.screenWidth,
    y: (y * geometry.imageHeight) / geometry.screenHeight,
  };
}

/** 把模型动作参数中的坐标换算为当前投影帧图片像素坐标（无法可靠换算时返回 undefined，仅显示文字标签） */
export function computeActionOverlayPoint(
  args: Record<string, unknown>,
  modelShot: DesktopFrameGeometry | undefined,
  frame: DesktopFrameGeometry | undefined,
): { x: number; y: number } | undefined {
  if (!frame) {
    return undefined;
  }
  const rawX = typeof args.x === "number" ? args.x : args.from_x;
  const rawY = typeof args.y === "number" ? args.y : args.from_y;
  if (typeof rawX !== "number" || !Number.isFinite(rawX) || typeof rawY !== "number" || !Number.isFinite(rawY)) {
    return undefined;
  }
  const cs = isRecord(args.coordinate_space) ? args.coordinate_space : undefined;
  const csW = positiveInt(cs?.width);
  const csH = positiveInt(cs?.height);
  const sourceW = csW ?? modelShot?.imageWidth ?? frame.imageWidth;
  const sourceH = csH ?? modelShot?.imageHeight ?? frame.imageHeight;
  const screen = modelShot ?? frame;
  const desktopX = (rawX * screen.screenWidth) / sourceW;
  const desktopY = (rawY * screen.screenHeight) / sourceH;
  return desktopToImagePoint(desktopX, desktopY, frame);
}
