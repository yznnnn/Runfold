import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sniffImageMime, type ImageAttachment } from "@runfold/agent-core";
import { atomicWriteFile } from "../../core/storage.ts";
import { ASSET_NAME_PATTERN } from "./log-format.ts";

const IMAGE_MIME_TO_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const EXTENSION_TO_IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const DATA_URL_PATTERN = /^data:([^;]+);base64,([\s\S]+)$/;

export interface PreparedAsset {
  asset: string;
  bytes: Buffer;
}

/** 会话附件的磁盘存取：按内容寻址落盘，读取时还原为 data URL */
export class AttachmentStore {
  constructor(
    private readonly rootDir: string,
    private readonly log: (line: string) => void,
  ) {}

  /** 解析图片并计算内容寻址文件名；不落盘，供客户端模式先上传服务器再写缓存 */
  prepare(image: ImageAttachment): PreparedAsset | null {
    const match = DATA_URL_PATTERN.exec(image.dataUrl);
    if (!match) {
      return null;
    }
    const base64 = match[2]!.replace(/\s+/g, "");
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length === 0) {
      return null;
    }
    // 以文件头字节判定真实格式，不信任 data URL 声明的 MIME
    const detected = sniffImageMime(bytes);
    const extension = detected ? IMAGE_MIME_TO_EXTENSION[detected] : undefined;
    if (!extension) {
      this.log(`[sessions] 不支持的图片内容（声明类型 ${match[1]}），跳过持久化`);
      return null;
    }
    // 内容寻址：同一张图片（相同压缩结果）在会话内只落盘一次
    const asset = `${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 24)}.${extension}`;
    return { asset, bytes };
  }

  /** 写入缓存文件（已存在则跳过） */
  async writePrepared(sessionId: string, asset: string, bytes: Buffer): Promise<void> {
    if (!ASSET_NAME_PATTERN.test(asset)) {
      return;
    }
    const dir = this.assetsDir(sessionId);
    const target = path.join(dir, asset);
    if (await fileExists(target)) {
      return;
    }
    await fs.mkdir(dir, { recursive: true });
    await atomicWriteFile(target, bytes);
  }

  async save(sessionId: string, image: ImageAttachment): Promise<string | null> {
    const prepared = this.prepare(image);
    if (!prepared) {
      return null;
    }
    await this.writePrepared(sessionId, prepared.asset, prepared.bytes);
    return prepared.asset;
  }

  /** 读取缓存附件原始字节；缺失时返回 null */
  async readBytes(sessionId: string, asset: string): Promise<Buffer | null> {
    if (!ASSET_NAME_PATTERN.test(asset)) {
      return null;
    }
    try {
      return await fs.readFile(path.join(this.assetsDir(sessionId), asset));
    } catch {
      return null;
    }
  }

  /** 把附件原始字节还原为 data URL */
  toDataUrl(asset: string, bytes: Buffer): string | null {
    if (!ASSET_NAME_PATTERN.test(asset)) {
      return null;
    }
    const extension = path.extname(asset).slice(1).toLowerCase();
    const mime = EXTENSION_TO_IMAGE_MIME[extension];
    if (!mime) {
      return null;
    }
    return `data:${mime};base64,${bytes.toString("base64")}`;
  }

  async read(sessionId: string, asset: string): Promise<string | null> {
    if (!ASSET_NAME_PATTERN.test(asset)) {
      return null;
    }
    const extension = path.extname(asset).slice(1).toLowerCase();
    const mime = EXTENSION_TO_IMAGE_MIME[extension];
    if (!mime) {
      return null;
    }
    try {
      const data = await fs.readFile(path.join(this.assetsDir(sessionId), asset));
      return `data:${mime};base64,${data.toString("base64")}`;
    } catch (error) {
      this.log(
        `[sessions] 读取附件 ${asset} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async remove(sessionId: string): Promise<void> {
    await fs.rm(this.assetsDir(sessionId), { recursive: true, force: true });
  }

  private assetsDir(sessionId: string): string {
    return path.join(this.rootDir, `${sessionId}.assets`);
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
