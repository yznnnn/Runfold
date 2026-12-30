import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  SessionIndex,
  SessionSummary,
} from "@runfold/core";
import { atomicWriteJson, isSafeFileId, readJsonWithRetry } from "../../core/storage.ts";
import {
  deriveTitle,
  isRecord,
  normalizeGeneratedTitle,
  normalizeSummary,
  parseLogFile,
  summarizeLog,
} from "./log-format.ts";
import { SESSION_SCHEMA_VERSION } from "./log-parser.ts";

/** 客户端模式索引远端协调：条件 PUT 与冲突后重新拉取服务器索引 */
export interface SessionIndexRemote {
  fetch(): Promise<{ text: string; etag: string | null } | null>;
  put(body: string, etag: string | null): Promise<{ etag: string }>;
}

const MAX_INDEX_ATTEMPTS = 3;

function isEtagConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as { status?: unknown; code?: unknown };
  return record.status === 412 || record.code === "etag_mismatch";
}

/** 会话索引状态管理：index.json 的加载、损坏重建、排序与摘要更新 */
export class SessionIndexStore {
  private readonly indexPath: string;
  private index: SessionIndex;
  private etag: string | null = null;

  constructor(
    private readonly rootDir: string,
    private readonly workspaceRoot: string,
    private readonly log: (line: string) => void,
    private readonly remote?: SessionIndexRemote,
  ) {
    this.indexPath = path.join(rootDir, "index.json");
    this.index = this.emptyIndex();
  }

  private emptyIndex(): SessionIndex {
    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: null,
      sessions: [],
    };
  }

  /** 本地 / 服务器模式：读取磁盘索引，缺失或损坏时扫描日志重建并写盘 */
  async init(): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true });
    const result = await readJsonWithRetry<SessionIndex>(this.indexPath, this.log);
    if (result.status === "ok" && this.isValidIndex(result.value)) {
      if (
        result.value.schemaVersion !== undefined &&
        result.value.schemaVersion > SESSION_SCHEMA_VERSION
      ) {
        this.log("[sessions] 索引 schemaVersion 高于当前支持版本，尽力只读解析");
      }
      const normalized = this.normalizeIndex(result.value);
      const previousActive =
        typeof result.value.activeSessionId === "string" ? result.value.activeSessionId : null;
      const resolved = this.resolveActiveId(normalized, previousActive);
      normalized.activeSessionId = resolved;
      this.index = normalized;
      if (previousActive !== resolved) {
        await this.persistLocal();
      }
      return;
    }
    if (result.status === "error") {
      this.log("[sessions] 会话索引损坏，正在扫描会话日志重建");
    }
    await this.rebuild(true);
    await this.persistLocal();
  }

  /** 客户端离线缓存：只读取本地缓存索引（缺失时仅从缓存日志重建内存态），不写盘 */
  async initReadOnly(): Promise<void> {
    const result = await readJsonWithRetry<SessionIndex>(this.indexPath, this.log);
    if (result.status === "ok" && this.isValidIndex(result.value)) {
      const normalized = this.normalizeIndex(result.value);
      const previousActive =
        typeof result.value.activeSessionId === "string" ? result.value.activeSessionId : null;
      normalized.activeSessionId = this.resolveActiveId(normalized, previousActive);
      this.index = normalized;
      return;
    }
    await this.rebuild(false);
  }

  /** 客户端在线：用服务器返回的 index.json 覆盖内存与缓存索引 */
  async loadFromServer(fetched: { text: string; etag: string | null }): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(fetched.text);
    } catch {
      raw = undefined;
    }
    if (this.isValidIndex(raw)) {
      const normalized = this.normalizeIndex(raw);
      const previousActive =
        typeof raw.activeSessionId === "string" ? raw.activeSessionId : null;
      normalized.activeSessionId = this.resolveActiveId(normalized, previousActive);
      this.index = normalized;
    } else {
      this.log("[sessions] 服务器索引无法解析，按空索引处理");
      this.index = this.emptyIndex();
    }
    this.etag = fetched.etag;
    await this.writeCacheFile();
  }

  /** 客户端在线且服务器返回 404：视为空索引 */
  async applyEmptyFromServer(): Promise<void> {
    this.index = this.emptyIndex();
    this.etag = null;
    await fs.rm(this.indexPath, { force: true }).catch(() => undefined);
  }

  getActiveSessionId(): string | null {
    return this.index.activeSessionId;
  }

  getEtag(): string | null {
    return this.etag;
  }

  listSessions(): SessionSummary[] {
    return this.index.sessions.map((session) => ({ ...session }));
  }

  hasSession(sessionId: string): boolean {
    return this.index.sessions.some((session) => session.id === sessionId);
  }

  /** 用户发言落盘后更新会话摘要，返回是否为新建会话 */
  async applyUserAppend(sessionId: string, ts: number, fallbackTitle: string): Promise<boolean> {
    let created = false;
    await this.commit((index) => {
      let entry = index.sessions.find((session) => session.id === sessionId);
      if (!entry) {
        created = true;
        entry = {
          id: sessionId,
          title: fallbackTitle,
          createdAt: ts,
          updatedAt: ts,
          model: "",
          stepCount: 0,
        };
        index.sessions.push(entry);
      } else {
        entry.updatedAt = Math.max(entry.updatedAt, ts);
      }
      index.activeSessionId = sessionId;
    }, true);
    return created;
  }

  /** 新的 step 落盘后更新内存摘要（不立即持久化，等 turn_end 一并写入） */
  recordStepAppend(sessionId: string, endedAt: number): void {
    const entry = this.index.sessions.find((session) => session.id === sessionId);
    if (entry) {
      entry.stepCount += 1;
      entry.updatedAt = Math.max(entry.updatedAt, endedAt);
    }
  }

  async recordTurnEnd(sessionId: string, ts: number, model: string | undefined): Promise<void> {
    // 412 重放时以内存中已累计的 stepCount 为下限，避免重放丢失尚未持久化的步数
    const stepFloor = this.index.sessions.find((session) => session.id === sessionId)?.stepCount ?? 0;
    await this.commit((index) => {
      const entry = index.sessions.find((session) => session.id === sessionId);
      if (entry) {
        entry.updatedAt = Math.max(entry.updatedAt, ts);
        if (model) {
          entry.model = model;
        }
        entry.stepCount = Math.max(entry.stepCount, stepFloor);
      }
    }, true);
  }

  async setActiveSession(sessionId: string | null): Promise<void> {
    if (sessionId !== null && !this.hasSession(sessionId)) {
      throw new Error("会话不存在");
    }
    if (this.index.activeSessionId === sessionId) {
      return;
    }
    await this.commit((index) => {
      index.activeSessionId = sessionId;
    }, true);
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    if (!this.hasSession(sessionId)) {
      throw new Error("会话不存在");
    }
    await this.commit((index) => {
      const entry = index.sessions.find((session) => session.id === sessionId);
      if (!entry) {
        throw new Error("会话不存在");
      }
      entry.title = deriveTitle(title);
    }, true);
  }

  /**
   * 写入模型生成的标题；仅当当前标题仍为首次发言的默认标题时生效，
   * 避免覆盖用户的手动重命名或已删除的会话。
   */
  async applyGeneratedTitle(
    sessionId: string,
    fallbackTitle: string,
    rawTitle: string,
  ): Promise<string | null> {
    const title = normalizeGeneratedTitle(rawTitle);
    if (!title) {
      return null;
    }
    let applied: string | null = null;
    const current = this.index.sessions.find((session) => session.id === sessionId);
    if (!current || current.title !== fallbackTitle || title === current.title) {
      return null;
    }
    await this.commit((index) => {
      const entry = index.sessions.find((session) => session.id === sessionId);
      applied = null;
      if (!entry || entry.title !== fallbackTitle || title === entry.title) {
        return;
      }
      entry.title = title;
      applied = title;
    }, true);
    return applied;
  }

  /** 删除会话摘要并返回新的 activeSessionId */
  async removeSession(sessionId: string): Promise<string | null> {
    let activeId: string | null = null;
    await this.commit((index) => {
      index.sessions = index.sessions.filter((session) => session.id !== sessionId);
      if (index.activeSessionId === sessionId) {
        index.activeSessionId = index.sessions[0]?.id ?? null;
      }
      activeId = index.activeSessionId;
    }, true);
    return activeId ?? this.index.activeSessionId;
  }

  /**
   * 统一变更提交：本地模式直接修改内存并按需写盘；
   * 客户端模式以内存状态为基础条件 PUT 到服务器，412 时重新拉取服务器索引并重放本次变更（最多 3 次）。
   */
  private async commit(mutate: (index: SessionIndex) => void, persist: boolean): Promise<void> {
    if (!this.remote) {
      mutate(this.index);
      this.sortSessions(this.index);
      if (persist) {
        await this.persistLocal();
      }
      return;
    }
    if (!persist) {
      mutate(this.index);
      this.sortSessions(this.index);
      return;
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_INDEX_ATTEMPTS; attempt += 1) {
      const candidate = structuredClone(this.index);
      mutate(candidate);
      candidate.schemaVersion = SESSION_SCHEMA_VERSION;
      candidate.workspaceRoot = this.workspaceRoot;
      this.sortSessions(candidate);
      const body = `${JSON.stringify(this.serializeIndex(candidate), null, 2)}\n`;
      try {
        const { etag } = await this.remote.put(body, this.etag);
        this.index = candidate;
        this.etag = etag;
        await this.writeCacheFile();
        return;
      } catch (error) {
        if (!isEtagConflict(error)) {
          throw error;
        }
        lastError = error;
        const fetched = await this.remote.fetch();
        if (fetched) {
          let raw: unknown;
          try {
            raw = JSON.parse(fetched.text);
          } catch {
            raw = undefined;
          }
          if (this.isValidIndex(raw)) {
            const normalized = this.normalizeIndex(raw);
            const previousActive =
              typeof raw.activeSessionId === "string" ? raw.activeSessionId : null;
            normalized.activeSessionId = this.resolveActiveId(normalized, previousActive);
            this.index = normalized;
          } else {
            this.index = this.emptyIndex();
          }
          this.etag = fetched.etag;
        } else {
          this.index = this.emptyIndex();
          this.etag = null;
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("会话索引写入冲突，请稍后重试");
  }

  private isValidIndex(value: unknown): value is SessionIndex {
    return isRecord(value) && Array.isArray(value.sessions);
  }

  private normalizeIndex(raw: SessionIndex): SessionIndex {
    const sessions = raw.sessions
      .map((item) => normalizeSummary(item))
      .filter((item): item is SessionSummary => item !== null);
    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: typeof raw.activeSessionId === "string" ? raw.activeSessionId : null,
      sessions,
    };
  }

  private resolveActiveId(index: SessionIndex, activeId: string | null): string | null {
    if (activeId && index.sessions.some((session) => session.id === activeId)) {
      return activeId;
    }
    return index.sessions[0]?.id ?? null;
  }

  private async rebuild(persist: boolean): Promise<void> {
    const entries = await fs.readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
    const sessions: SessionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      const id = entry.name.slice(0, -".jsonl".length);
      if (!isSafeFileId(id)) {
        continue;
      }
      try {
        const text = await fs.readFile(path.join(this.rootDir, entry.name), "utf8");
        const parsed = parseLogFile(text, this.log, entry.name);
        if (parsed) {
          sessions.push(summarizeLog(id, parsed));
        }
      } catch (error) {
        this.log(
          `[sessions] 扫描 ${entry.name} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    this.index = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: sessions[0]?.id ?? null,
      sessions,
    };
    if (persist) {
      this.log(`[sessions] 已重建索引：${sessions.length} 个会话`);
    }
  }

  private sortSessions(index: SessionIndex): void {
    index.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private serializeIndex(index: SessionIndex): SessionIndex {
    return {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: index.activeSessionId,
      sessions: index.sessions,
    };
  }

  private async persistLocal(): Promise<void> {
    await atomicWriteJson(this.indexPath, this.serializeIndex(this.index));
  }

  /** 客户端模式：把内存索引写入本地缓存文件（缓存写失败不影响已成功的服务器写入） */
  private async writeCacheFile(): Promise<void> {
    try {
      await fs.mkdir(this.rootDir, { recursive: true });
      await this.persistLocal();
    } catch (error) {
      this.log(
        `[sessions] 写入本地索引缓存失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
