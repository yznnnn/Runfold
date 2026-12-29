import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import {
  atomicWriteFile,
  isSafeAssetName,
  isSafeFileId,
  isSafeMachineKey,
  isSafeRelativePath,
  resolveInside,
} from "../core/storage.ts";
import type {
  ArchiveScanResult,
  HealthResponse,
  IndexWriteResponse,
  MachineRegistration,
  ManifestFileInfo,
  ResourceManifestResponse,
  ServerSpeechStatus,
  SessionAppendResponse,
  SkillManifestResponse,
} from "@runfold/protocol";
import { scanArchive } from "./archive.ts";

export type { ServerSpeechStatus } from "@runfold/protocol";

export const API_PREFIX = "/api/v1";

const INDEX_BODY_LIMIT = 2 * 1024 * 1024;
const MACHINE_BODY_LIMIT = 16 * 1024;
const APPEND_BODY_LIMIT = 16 * 1024 * 1024 + 4096;
const ASSET_BODY_LIMIT = 16 * 1024 * 1024;
const DEFAULT_BODY_LIMIT = 1024 * 1024;
const MAX_APPEND_DATA_BYTES = 16 * 1024 * 1024;

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export interface ServerSpeechBridge {
  getStatus(): Promise<ServerSpeechStatus>;
  startDownload(): Promise<ServerSpeechStatus>;
}

export interface ServerRoutesOptions {
  dataDir: string;
  token: string;
  log: (line: string) => void;
  speech?: ServerSpeechBridge;
}

export class RouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "RouteError";
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(payload.length),
    ...headers,
  });
  res.end(payload);
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): void {
  sendJson(res, status, { error: { code, message }, ...extra });
}

function sendBytes(
  res: ServerResponse,
  status: number,
  bytes: Buffer,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": String(bytes.length),
    ...headers,
  });
  res.end(bytes);
}

function computeEtag(bytes: Buffer | string): string {
  return `"${crypto.createHash("sha256").update(bytes).digest("hex")}"`;
}

async function hashCodeStream(file: string): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let size = 0;
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve({ sha256: hash.digest("hex"), size }));
  });
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    throw new RouteError(413, "payload_too_large", "请求体超过大小限制");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) {
      throw new RouteError(413, "payload_too_large", "请求体超过大小限制");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const bytes = await readBody(req, limit);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new RouteError(400, "invalid_request", "请求体不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RouteError(400, "invalid_request", "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function isSafeConditionValue(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

/** 解析 If-Match / If-None-Match 头：支持逗号分隔列表、W/ 前缀与 * */
function headerMatches(header: string | undefined, etag: string): boolean {
  const value = isSafeConditionValue(header);
  if (!value) {
    return false;
  }
  return value
    .split(",")
    .map((item) => item.trim().replace(/^W\//, ""))
    .some((item) => item === "*" || item === etag);
}

function decodeSegments(pathname: string): string[] {
  const parts = pathname.split("/").filter((part) => part.length > 0);
  return parts.map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      throw new RouteError(400, "invalid_request", "路径参数编码非法");
    }
  });
}

function assertMachineKey(value: string | undefined): string {
  if (!value || !isSafeMachineKey(value)) {
    throw new RouteError(400, "invalid_request", "非法的机器标识");
  }
  return value;
}

function assertIdParam(value: string | undefined, label: string): string {
  if (!value || !isSafeFileId(value)) {
    throw new RouteError(400, "invalid_request", `非法的${label}`);
  }
  return value;
}

function assertAssetName(value: string | undefined): string {
  if (!value || !isSafeAssetName(value)) {
    throw new RouteError(400, "invalid_request", "非法的附件名称");
  }
  return value;
}

function contentTypeForAsset(asset: string): string {
  const extension = path.extname(asset).slice(1).toLowerCase();
  return IMAGE_CONTENT_TYPES[extension] ?? "application/octet-stream";
}

async function collectManifestFiles(
  root: string,
  log: (line: string) => void,
): Promise<ManifestFileInfo[]> {
  const files: ManifestFileInfo[] = [];
  const walk = async (relativeDir: string): Promise<void> => {
    const dir = relativeDir ? path.join(root, relativeDir) : root;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.includes(".tmp-") || entry.name.endsWith(".part")) {
        continue;
      }
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(relative);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        const { sha256, size } = await hashCodeStream(path.join(root, relative));
        files.push({ path: relative, size, sha256 });
      } catch (error) {
        log(
          `[server] 计算资源哈希失败 ${relative}：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };
  await walk("");
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export type ServerRouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export function createRoutes(options: ServerRoutesOptions): ServerRouteHandler {
  const dataDir = path.resolve(options.dataDir);
  const sessionsRoot = path.join(dataDir, "sessions");
  const skillsRoot = path.join(dataDir, "skills");
  const resourcesRoot = path.join(dataDir, "resources");
  const appendQueues = new Map<string, Promise<unknown>>();

  const log = options.log;

  const serializeAppend = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = appendQueues.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const wrapped = next.then(
      () => undefined,
      () => undefined,
    );
    appendQueues.set(key, wrapped);
    void wrapped.then(() => {
      if (appendQueues.get(key) === wrapped) {
        appendQueues.delete(key);
      }
    });
    return next;
  };

  const workspaceDir = (machineKey: string, workspaceKey: string): string =>
    path.join(sessionsRoot, machineKey, workspaceKey);

  const serveFile = async (
    res: ServerResponse,
    file: string,
    contentType: string,
  ): Promise<void> => {
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RouteError(404, "not_found", "文件不存在");
      }
      throw error;
    }
    sendBytes(res, 200, bytes, {
      "Content-Type": contentType,
      ETag: computeEtag(bytes),
    });
  };

  const resolveRelativeQuery = (url: URL, root: string): { relative: string; file: string } => {
    const relative = url.searchParams.get("path") ?? "";
    if (!isSafeRelativePath(relative)) {
      throw new RouteError(400, "invalid_request", "非法路径");
    }
    const file = resolveInside(root, relative);
    if (!file) {
      throw new RouteError(400, "invalid_request", "非法路径");
    }
    return { relative, file };
  };

  const speechStatus = async (): Promise<ServerSpeechStatus | null> => {
    if (!options.speech) {
      return null;
    }
    return options.speech.getStatus();
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (!pathname.startsWith(`${API_PREFIX}/`) && pathname !== API_PREFIX) {
      throw new RouteError(404, "not_found", "接口不存在");
    }
    const segments = decodeSegments(pathname.slice(API_PREFIX.length));

    // health 无需鉴权
    if (segments.length === 1 && segments[0] === "health" && method === "GET") {
      const health: HealthResponse = { ok: true, apiVersion: 1 };
      sendJson(res, 200, health);
      return;
    }

    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) {
      sendError(res, 401, "unauthorized", "缺少访问令牌");
      return;
    }
    const provided = auth.slice("Bearer ".length);
    const expected = options.token;
    const match =
      provided.length > 0 &&
      Buffer.byteLength(provided) === Buffer.byteLength(expected) &&
      crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    if (!match) {
      sendError(res, 401, "unauthorized", "访问令牌无效");
      return;
    }

    try {
      // ---- 共享配置（只读） ----
      if (segments.length === 1 && segments[0] === "settings") {
        if (method !== "GET") {
          throw new RouteError(405, "invalid_request", "配置不提供客户端写入接口");
        }
        await serveFile(res, path.join(dataDir, "settings.json"), "application/json; charset=utf-8");
        return;
      }

      // ---- 共享技能（只读） ----
      if (segments[0] === "skills" && segments[1] === "manifest" && segments.length === 2) {
        if (method !== "GET") {
          throw new RouteError(405, "invalid_request", "技能不提供客户端写入接口");
        }
        const manifest: SkillManifestResponse = {
          files: await collectManifestFiles(skillsRoot, log),
        };
        sendJson(res, 200, manifest);
        return;
      }
      if (segments[0] === "skills" && segments[1] === "file" && segments.length === 2) {
        if (method !== "GET") {
          throw new RouteError(405, "invalid_request", "技能不提供客户端写入接口");
        }
        const { file } = resolveRelativeQuery(url, skillsRoot);
        await serveFile(res, file, "application/octet-stream");
        return;
      }

      // ---- 机器注册 ----
      if (segments[0] === "machines" && segments.length === 2) {
        const machineKey = assertMachineKey(segments[1]);
        if (method !== "PUT") {
          throw new RouteError(405, "invalid_request", "不支持的请求方法");
        }
        const body = await readJsonBody(req, MACHINE_BODY_LIMIT);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const platform = typeof body.platform === "string" ? body.platform : "";
        if (!name || name.length > 80) {
          throw new RouteError(400, "invalid_request", "机器名称非法");
        }
        if (platform !== "win32" && platform !== "linux" && platform !== "darwin") {
          throw new RouteError(400, "invalid_request", "平台标识非法");
        }
        const meta: MachineRegistration = { machineKey, name, platform, lastSeenAt: Date.now() };
        await atomicWriteFile(
          path.join(sessionsRoot, machineKey, "machine.json"),
          `${JSON.stringify(meta, null, 2)}\n`,
          0o600,
        );
        sendJson(res, 200, meta);
        return;
      }

      // ---- 会话（机器命名空间） ----
      if (segments[0] === "workspaces" && segments.length >= 4) {
        const machineKey = assertMachineKey(segments[1]);
        const workspaceKey = assertIdParam(segments[2], "工作区标识");
        const dir = workspaceDir(machineKey, workspaceKey);

        if (segments[3] === "index" && segments.length === 4) {
          const indexFile = path.join(dir, "index.json");
          if (method === "GET") {
            await serveFile(res, indexFile, "application/json; charset=utf-8");
            return;
          }
          if (method === "PUT") {
            const ifMatch = isSafeConditionValue(req.headers["if-match"]);
            const ifNoneMatch = isSafeConditionValue(req.headers["if-none-match"]);
            if (!ifMatch && !ifNoneMatch) {
              throw new RouteError(
                428,
                "precondition_required",
                "索引写入需要 If-Match 或 If-None-Match: *",
              );
            }
            let current: Buffer | null = null;
            try {
              current = await fsp.readFile(indexFile);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
              }
            }
            const currentEtag = current ? computeEtag(current) : null;
            if (ifNoneMatch !== undefined) {
              const ok = current === null && (ifNoneMatch === "*" || ifNoneMatch === currentEtag);
              if (!ok) {
                throw new RouteError(412, "etag_mismatch", "索引已存在", {
                  etag: currentEtag,
                });
              }
            } else if (ifMatch !== undefined) {
              if (current === null || !headerMatches(ifMatch, computeEtag(current))) {
                throw new RouteError(412, "etag_mismatch", "索引已被其他写入方修改", {
                  etag: currentEtag,
                });
              }
            }
            const bytes = await readBody(req, INDEX_BODY_LIMIT);
            let parsed: unknown;
            try {
              parsed = JSON.parse(bytes.toString("utf8"));
            } catch {
              throw new RouteError(400, "invalid_request", "索引不是合法的 JSON");
            }
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
              throw new RouteError(400, "invalid_request", "索引必须是 JSON 对象");
            }
            const normalized = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, "utf8");
            await atomicWriteFile(indexFile, normalized);
            const etag = computeEtag(normalized);
            const result: IndexWriteResponse = { etag };
            sendJson(res, 200, result, { ETag: etag });
            return;
          }
          throw new RouteError(405, "invalid_request", "不支持的请求方法");
        }

        if (segments[3] === "sessions" && segments.length >= 5) {
          const sessionId = assertIdParam(segments[4], "会话标识");
          const jsonlFile = path.join(dir, `${sessionId}.jsonl`);
          const assetsDir = path.join(dir, `${sessionId}.assets`);

          if (segments.length === 5) {
            if (method === "GET") {
              await serveFile(res, jsonlFile, "application/x-ndjson");
              return;
            }
            if (method === "DELETE") {
              await fsp.rm(jsonlFile, { force: true });
              await fsp.rm(assetsDir, { recursive: true, force: true });
              res.writeHead(204);
              res.end();
              return;
            }
            throw new RouteError(405, "invalid_request", "不支持的请求方法");
          }

          if (segments[5] === "append" && segments.length === 6) {
            if (method !== "POST") {
              throw new RouteError(405, "invalid_request", "不支持的请求方法");
            }
            const body = await readJsonBody(req, APPEND_BODY_LIMIT);
            const offset = body.offset;
            const data = body.data;
            if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
              throw new RouteError(400, "invalid_request", "offset 非法");
            }
            if (typeof data !== "string") {
              throw new RouteError(400, "invalid_request", "data 必须是字符串");
            }
            const dataBytes = Buffer.byteLength(data, "utf8");
            if (dataBytes > MAX_APPEND_DATA_BYTES) {
              throw new RouteError(413, "payload_too_large", "单次追加数据超过大小限制");
            }
            const result = await serializeAppend(jsonlFile, async (): Promise<SessionAppendResponse> => {
              let size = 0;
              try {
                const stat = await fsp.stat(jsonlFile);
                size = stat.size;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                  throw error;
                }
              }
              if (size !== offset) {
                throw new RouteError(409, "offset_mismatch", "会话偏移不一致", { size });
              }
              await fsp.mkdir(dir, { recursive: true });
              await fsp.appendFile(jsonlFile, data, "utf8");
              return { size: offset + dataBytes };
            });
            sendJson(res, 200, result);
            return;
          }

          if (segments[5] === "assets" && segments.length === 7) {
            const asset = assertAssetName(segments[6]);
            const assetFile = path.join(assetsDir, asset);
            if (method === "PUT") {
              const bytes = await readBody(req, ASSET_BODY_LIMIT);
              if (bytes.length === 0) {
                throw new RouteError(400, "invalid_request", "附件内容为空");
              }
              try {
                await fsp.access(assetFile);
                res.writeHead(200, { "Cache-Control": "no-store" });
                res.end();
                return;
              } catch {
                // 不存在则写入
              }
              await fsp.mkdir(assetsDir, { recursive: true });
              await atomicWriteFile(assetFile, bytes, 0o600);
              res.writeHead(201, { "Cache-Control": "no-store" });
              res.end();
              return;
            }
            if (method === "GET") {
              await serveFile(res, assetFile, contentTypeForAsset(asset));
              return;
            }
            throw new RouteError(405, "invalid_request", "不支持的请求方法");
          }
        }
      }

      // ---- 中心归档（只读） ----
      if (segments[0] === "archive" && segments[1] === "sessions") {
        if (method !== "GET") {
          throw new RouteError(405, "invalid_request", "归档接口只读");
        }
        if (segments.length === 2) {
          const { machines, sessions } = await scanArchive(dataDir, log);
          const machineFilter = url.searchParams.get("machineKey")?.trim();
          const workspaceFilter = url.searchParams.get("workspaceKey")?.trim();
          const query = url.searchParams.get("q")?.trim().toLowerCase();
          const filtered = sessions.filter((session) => {
            if (machineFilter && session.machineKey !== machineFilter) {
              return false;
            }
            if (workspaceFilter && session.workspaceKey !== workspaceFilter) {
              return false;
            }
            if (query) {
              const haystack = `${session.title} ${session.id} ${session.workspaceRoot}`.toLowerCase();
              if (!haystack.includes(query)) {
                return false;
              }
            }
            return true;
          });
          const archiveResult: ArchiveScanResult = { machines, sessions: filtered };
          sendJson(res, 200, archiveResult);
          return;
        }
        const machineKey = assertMachineKey(segments[2]);
        const workspaceKey = assertIdParam(segments[3], "工作区标识");
        const sessionId = assertIdParam(segments[4], "会话标识");
        const dir = workspaceDir(machineKey, workspaceKey);
        if (segments.length === 5) {
          await serveFile(res, path.join(dir, `${sessionId}.jsonl`), "application/x-ndjson");
          return;
        }
        if (segments.length === 7 && segments[5] === "assets") {
          const asset = assertAssetName(segments[6]);
          await serveFile(
            res,
            path.join(dir, `${sessionId}.assets`, asset),
            contentTypeForAsset(asset),
          );
          return;
        }
        throw new RouteError(404, "not_found", "接口不存在");
      }

      // ---- 资源分发 ----
      if (segments[0] === "resources") {
        if (segments[1] === "manifest" && segments.length === 2) {
          if (method !== "GET") {
            throw new RouteError(405, "invalid_request", "不支持的请求方法");
          }
          const manifest: ResourceManifestResponse = {
            files: await collectManifestFiles(resourcesRoot, log),
          };
          sendJson(res, 200, manifest);
          return;
        }
        if (segments[1] === "file" && segments.length === 2) {
          if (method !== "GET") {
            throw new RouteError(405, "invalid_request", "不支持的请求方法");
          }
          const { file } = resolveRelativeQuery(url, resourcesRoot);
          await serveFile(res, file, "application/octet-stream");
          return;
        }
        if (segments[1] === "speech-model" && segments[2] === "download" && segments.length === 3) {
          if (method !== "POST") {
            throw new RouteError(405, "invalid_request", "不支持的请求方法");
          }
          if (!options.speech) {
            throw new RouteError(404, "not_found", "当前服务未提供语音模型下载能力");
          }
          const status = await options.speech.startDownload();
          sendJson(res, 200, status);
          return;
        }
        if (segments[1] === "speech-model" && segments[2] === "status" && segments.length === 3) {
          if (method !== "GET") {
            throw new RouteError(405, "invalid_request", "不支持的请求方法");
          }
          const status = await speechStatus();
          if (!status) {
            throw new RouteError(404, "not_found", "当前服务未提供语音模型状态");
          }
          sendJson(res, 200, status);
          return;
        }
      }

      throw new RouteError(404, "not_found", "接口不存在");
    } catch (error) {
      if (error instanceof RouteError) {
        sendError(res, error.status, error.code, error.message, error.extra);
        return;
      }
      log(
        `[server] 处理 ${method} ${pathname} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      sendError(res, 500, "internal_error", "服务器内部错误");
    }
  };
}
