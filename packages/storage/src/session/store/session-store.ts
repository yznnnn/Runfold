import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  SESSION_SCHEMA_VERSION,
  normalizeContexts,
  type ChatContextItem,
  type ChatMessage,
  type ImageAttachment,
  type PersistedUserImage,
  type SessionHeaderRecord,
  type SessionReplayEvent,
  type SessionStepRecord,
  type SessionSummary,
  type SessionTurnEndRecord,
  type SessionUserRecord,
} from "@runfold/agent-core";
import type { SessionDetails } from "@runfold/protocol";
import {
  OFFLINE_SESSION_READ_MESSAGE,
  type RemoteSessionTransport,
} from "../../remote/session-transport.ts";
import { isSafeFileId, workspaceKey } from "../../core/storage.ts";
import { AttachmentStore, type PreparedAsset } from "./attachments.ts";
import {
  buildModelHistory,
  deriveTitle,
  normalizePositiveInt,
  parseLogFile,
  toReplayEvents,
  toToolCallLogRecord,
} from "./log-format.ts";
import { SessionIndexStore } from "./session-index.ts";

export interface LoadedSession {
  id: string;
  header: SessionHeaderRecord;
  events: SessionReplayEvent[];
  history: ChatMessage[];
}

export interface AppendUserInput {
  turnId: string;
  ts: number;
  content: string;
  images?: ImageAttachment[];
  contexts?: ChatContextItem[];
}

function isOffsetConflictError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { status?: unknown }).status === 409;
}

function isNetworkUncertainError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 0 || (typeof status === "number" && status >= 500);
}

/**
 * 会话存储门面：串联写队列、JSONL 追加与会话读取，
 * 日志格式/回放委托 log-format，附件读写委托 AttachmentStore，索引状态委托 SessionIndexStore。
 * 客户端模式下通过 RemoteSessionTransport 先写服务器再更新本地缓存。
 */
export class SessionStore {
  private readonly workspaceRoot: string;
  private readonly rootDir: string;
  private readonly attachments: AttachmentStore;
  private readonly index: SessionIndexStore;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    machineKey: string,
    workspaceRoot: string | undefined,
    private readonly log: (line: string) => void,
    private readonly remote?: RemoteSessionTransport,
  ) {
    if (!isSafeFileId(machineKey)) {
      throw new Error("非法的机器标识");
    }
    this.workspaceRoot = workspaceRoot ?? "";
    this.rootDir = path.join(dataDir, "sessions", machineKey, workspaceKey(workspaceRoot));
    this.attachments = new AttachmentStore(this.rootDir, log);
    this.index = new SessionIndexStore(
      this.rootDir,
      this.workspaceRoot,
      log,
      remote
        ? {
            fetch: () => remote.getIndex(),
            put: (body, etag) => remote.putIndex(body, etag),
          }
        : undefined,
    );
  }

  async init(): Promise<void> {
    await this.enqueue(async () => {
      if (!this.remote) {
        await this.index.init();
        return;
      }
      if (this.remote.isOnline()) {
        try {
          const fetched = await this.remote.getIndex();
          if (fetched) {
            await this.index.loadFromServer(fetched);
          } else {
            await this.index.applyEmptyFromServer();
          }
          await this.cleanupStaleCache();
          return;
        } catch (error) {
          this.log(
            `[sessions] 从服务器刷新索引失败，使用本地缓存：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      await this.index.initReadOnly();
    });
  }

  /** 客户端缓存以服务器为准：清理缓存中服务器已不存在的会话日志与附件目录 */
  private async cleanupStaleCache(): Promise<void> {
    const alive = new Set(this.index.listSessions().map((session) => session.id));
    const entries = await fs.readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const id = entry.name.slice(0, -".jsonl".length);
        if (!alive.has(id)) {
          await fs.rm(path.join(this.rootDir, entry.name), { force: true }).catch(() => undefined);
        }
      } else if (entry.isDirectory() && entry.name.endsWith(".assets")) {
        const id = entry.name.slice(0, -".assets".length);
        if (!alive.has(id)) {
          await fs
            .rm(path.join(this.rootDir, entry.name), { recursive: true, force: true })
            .catch(() => undefined);
        }
      }
    }
  }

  getActiveSessionId(): string | null {
    return this.index.getActiveSessionId();
  }

  listSessions(): SessionSummary[] {
    return this.index.listSessions();
  }

  createSessionId(): string {
    return crypto.randomUUID();
  }

  async getSessionDetails(sessionId: string): Promise<SessionDetails> {
    this.assertSessionId(sessionId);
    const filePath = this.sessionFile(sessionId);
    let exists = false;
    try {
      await fs.access(filePath);
      exists = true;
    } catch {
      // 尚未发言的新会话还没有会话文件
    }
    return { sessionId, filePath, exists };
  }

  async flush(): Promise<void> {
    await this.chain;
  }

  async appendUser(
    sessionId: string,
    input: AppendUserInput,
  ): Promise<{ created: boolean; fallbackTitle: string }> {
    return this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const prepared = await this.persistImages(sessionId, input.images ?? []);
      const persistedImages = prepared.images;
      const contexts = normalizeContexts(input.contexts);
      const header: SessionHeaderRecord = {
        type: "session",
        schemaVersion: SESSION_SCHEMA_VERSION,
        id: sessionId,
        workspaceRoot: this.workspaceRoot,
        createdAt: input.ts,
      };
      const record: SessionUserRecord = {
        type: "user",
        turnId: input.turnId,
        ts: input.ts,
        content: input.content,
        ...(persistedImages.length > 0 ? { images: persistedImages } : {}),
        ...(contexts.length > 0 ? { contexts } : {}),
      };
      await this.appendLines(sessionId, (offset) => {
        const lines: string[] = [];
        if (offset === 0) {
          lines.push(JSON.stringify(header));
        }
        lines.push(JSON.stringify(record));
        return lines;
      });

      const fallbackTitle = deriveTitle(input.content);
      const created = await this.index.applyUserAppend(sessionId, input.ts, fallbackTitle);
      return { created, fallbackTitle };
    });
  }

  async appendStep(sessionId: string, record: SessionStepRecord): Promise<void> {
    await this.enqueue(async () => {
      this.assertSessionId(sessionId);
      // Step 正文与工具结果分行写入：每个工具调用一条 tool_call 记录，避免单行过长
      const { toolCalls, ...stepFields } = record;
      const lines = [JSON.stringify(stepFields)];
      for (const tool of toolCalls ?? []) {
        const prepared = await this.persistImages(sessionId, tool.images ?? []);
        lines.push(
          JSON.stringify(
            toToolCallLogRecord(
              record.turnId,
              record.index,
              tool,
              prepared.images.length > 0 ? prepared.images : undefined,
            ),
          ),
        );
      }
      await this.appendLines(sessionId, () => lines);
      this.index.recordStepAppend(sessionId, record.endedAt);
    });
  }

  async appendTurnEnd(sessionId: string, record: SessionTurnEndRecord): Promise<void> {
    await this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const line = JSON.stringify(record);
      await this.appendLines(sessionId, () => [line]);
      await this.index.recordTurnEnd(sessionId, record.ts, record.meta?.model);
    });
  }

  async loadSession(sessionId: string): Promise<LoadedSession | null> {
    if (!isSafeFileId(sessionId)) {
      return null;
    }
    const file = this.sessionFile(sessionId);
    let text: string;
    const cached = await readFileMaybe(file);
    if (cached !== null) {
      text = cached.toString("utf8");
    } else if (this.remote) {
      if (!this.remote.isOnline()) {
        throw new Error(OFFLINE_SESSION_READ_MESSAGE);
      }
      let fetched: { bytes: Buffer } | null;
      try {
        fetched = await this.remote.getSession(sessionId);
      } catch (error) {
        throw new Error(
          `加载会话失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!fetched) {
        return null;
      }
      await this.writeCacheFile(sessionId, fetched.bytes);
      text = fetched.bytes.toString("utf8");
    } else {
      this.log(`[sessions] 读取会话 ${sessionId} 失败：文件不存在`);
      return null;
    }
    const parsed = parseLogFile(text, this.log, `${sessionId}.jsonl`);
    if (!parsed) {
      return null;
    }
    const events = await toReplayEvents(parsed.events, (asset) =>
      this.readAsset(sessionId, asset),
    );
    return {
      id: sessionId,
      header: parsed.header,
      events,
      history: buildModelHistory(events),
    };
  }

  async setActiveSession(sessionId: string | null): Promise<void> {
    await this.enqueue(async () => {
      if (sessionId !== null) {
        this.assertSessionId(sessionId);
      }
      await this.index.setActiveSession(sessionId);
    });
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.enqueue(async () => {
      this.assertSessionId(sessionId);
      await this.index.renameSession(sessionId, title);
    });
  }

  async applyGeneratedTitle(
    sessionId: string,
    fallbackTitle: string,
    rawTitle: string,
  ): Promise<string | null> {
    return this.enqueue(async () => {
      this.assertSessionId(sessionId);
      return this.index.applyGeneratedTitle(sessionId, fallbackTitle, rawTitle);
    });
  }

  async deleteSession(sessionId: string): Promise<string | null> {
    return this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const exists =
        this.index.hasSession(sessionId) || (await fileExists(this.sessionFile(sessionId)));
      if (!exists) {
        throw new Error("会话不存在");
      }
      if (this.remote) {
        await this.remote.deleteSession(sessionId);
      }
      await fs.rm(this.sessionFile(sessionId), { force: true });
      await this.attachments.remove(sessionId);
      return this.index.removeSession(sessionId);
    });
  }

  /** 解析图片、上传到服务器（客户端模式）并写入本地缓存，返回持久化引用 */
  private async persistImages(
    sessionId: string,
    images: readonly ImageAttachment[],
  ): Promise<{ images: PersistedUserImage[]; prepared: PreparedAsset[] }> {
    const persisted: PersistedUserImage[] = [];
    const preparedAssets: PreparedAsset[] = [];
    for (const image of images) {
      const prepared = this.attachments.prepare(image);
      if (!prepared) {
        continue;
      }
      if (this.remote) {
        await this.remote.putAsset(sessionId, prepared.asset, prepared.bytes);
      }
      await this.attachments.writePrepared(sessionId, prepared.asset, prepared.bytes);
      preparedAssets.push(prepared);
      persisted.push({
        ...(image.name ? { name: image.name.slice(0, 120) } : {}),
        ...(normalizePositiveInt(image.width) !== undefined
          ? { width: normalizePositiveInt(image.width) }
          : {}),
        ...(normalizePositiveInt(image.height) !== undefined
          ? { height: normalizePositiveInt(image.height) }
          : {}),
        asset: prepared.asset,
      });
    }
    return { images: persisted, prepared: preparedAssets };
  }

  /**
   * 追加 NDJSON 行：本地模式直接追写文件；客户端模式按当前缓存字节数作为偏移，
   * 先 POST 到服务器，成功后再追加本地缓存；409/超时/网络错误时拉取完整会话对账，
   * 已包含本批数据视为成功，未写入则用新偏移重试一次。
   */
  private async appendLines(
    sessionId: string,
    makeLines: (offset: number) => string[],
  ): Promise<void> {
    const file = this.sessionFile(sessionId);
    if (!this.remote) {
      const offset = await fileSize(file);
      const text = `${makeLines(offset).join("\n")}\n`;
      await fs.mkdir(this.rootDir, { recursive: true });
      await fs.appendFile(file, text, "utf8");
      return;
    }
    let offset = await fileSize(file);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const text = `${makeLines(offset).join("\n")}\n`;
      try {
        const { size } = await this.remote.appendSession(sessionId, offset, text);
        await fs.mkdir(this.rootDir, { recursive: true });
        await fs.appendFile(file, text, "utf8");
        if ((await fileSize(file)) !== size) {
          await this.refreshCacheFromServer(sessionId).catch(() => undefined);
        }
        return;
      } catch (error) {
        lastError = error;
        const retriable = isOffsetConflictError(error) || isNetworkUncertainError(error);
        if (!retriable || attempt === 1) {
          if (retriable) {
            await this.refreshCacheFromServer(sessionId).catch(() => undefined);
          }
          throw error;
        }
        let fetched: { bytes: Buffer } | null | undefined;
        try {
          fetched = await this.remote.getSession(sessionId);
        } catch (fetchError) {
          this.log(
            `[sessions] 追加对账拉取会话失败：${fetchError instanceof Error ? fetchError.message : String(fetchError)}`,
          );
          throw error;
        }
        const serverText = fetched ? fetched.bytes.toString("utf8") : "";
        if (fetched && (serverText.endsWith(text) || serverText.includes(text))) {
          // 服务端已写入本批数据，视为成功并刷新缓存
          await this.writeCacheFile(sessionId, fetched.bytes);
          return;
        }
        const serverBytes = fetched ? fetched.bytes : Buffer.alloc(0);
        await this.writeCacheFile(sessionId, serverBytes);
        offset = serverBytes.length;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("会话追加失败");
  }

  private async refreshCacheFromServer(sessionId: string): Promise<void> {
    if (!this.remote) {
      return;
    }
    const fetched = await this.remote.getSession(sessionId);
    await this.writeCacheFile(sessionId, fetched ? fetched.bytes : Buffer.alloc(0));
  }

  private async writeCacheFile(sessionId: string, bytes: Buffer): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true });
    await fs.writeFile(this.sessionFile(sessionId), bytes);
  }

  private async readAsset(sessionId: string, asset: string): Promise<string | null> {
    const cached = await this.attachments.readBytes(sessionId, asset);
    if (cached) {
      return this.attachments.toDataUrl(asset, cached);
    }
    if (!this.remote) {
      this.log(`[sessions] 读取附件 ${asset} 失败：文件不存在`);
      return null;
    }
    if (!this.remote.isOnline()) {
      return null;
    }
    try {
      const bytes = await this.remote.getAsset(sessionId, asset);
      if (!bytes) {
        this.log(`[sessions] 读取附件 ${asset} 失败：服务器不存在该附件`);
        return null;
      }
      await this.attachments.writePrepared(sessionId, asset, bytes);
      return this.attachments.toDataUrl(asset, bytes);
    } catch (error) {
      this.log(
        `[sessions] 从服务器读取附件 ${asset} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private assertSessionId(sessionId: string): void {
    if (!isSafeFileId(sessionId)) {
      throw new Error("非法的会话标识");
    }
  }

  private sessionFile(sessionId: string): string {
    return path.join(this.rootDir, `${sessionId}.jsonl`);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task, task);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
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

async function fileSize(file: string): Promise<number> {
  try {
    const stat = await fs.stat(file);
    return stat.size;
  } catch {
    return 0;
  }
}

async function readFileMaybe(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}
