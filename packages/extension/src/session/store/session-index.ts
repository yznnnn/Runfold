import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  SESSION_SCHEMA_VERSION,
  type SessionIndex,
  type SessionSummary,
} from "@runfold/agent-core";
import { atomicWriteJson, isSafeFileId, readJsonWithRetry } from "../../storage.ts";
import {
  deriveTitle,
  isRecord,
  normalizeGeneratedTitle,
  normalizeSummary,
  parseLogFile,
  summarizeLog,
} from "./log-format.ts";

/** 会话索引状态管理：index.json 的加载、损坏重建、排序与摘要更新 */
export class SessionIndexStore {
  private readonly indexPath: string;
  private index: SessionIndex;

  constructor(
    private readonly rootDir: string,
    private readonly workspaceRoot: string,
    private readonly log: (line: string) => void,
  ) {
    this.indexPath = path.join(rootDir, "index.json");
    this.index = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: null,
      sessions: [],
    };
  }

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
        await this.persist();
      }
      return;
    }
    if (result.status === "error") {
      this.log("[sessions] 会话索引损坏，正在扫描会话日志重建");
    }
    await this.rebuild();
  }

  getActiveSessionId(): string | null {
    return this.index.activeSessionId;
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
    let entry = this.index.sessions.find((session) => session.id === sessionId);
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
      this.index.sessions.push(entry);
    } else {
      entry.updatedAt = Math.max(entry.updatedAt, ts);
    }
    this.index.activeSessionId = sessionId;
    this.sortSessions();
    await this.persist();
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
    const entry = this.index.sessions.find((session) => session.id === sessionId);
    if (entry) {
      entry.updatedAt = Math.max(entry.updatedAt, ts);
      if (model) {
        entry.model = model;
      }
    }
    this.sortSessions();
    await this.persist();
  }

  async setActiveSession(sessionId: string | null): Promise<void> {
    if (sessionId !== null && !this.hasSession(sessionId)) {
      throw new Error("会话不存在");
    }
    if (this.index.activeSessionId === sessionId) {
      return;
    }
    this.index.activeSessionId = sessionId;
    await this.persist();
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    const entry = this.index.sessions.find((session) => session.id === sessionId);
    if (!entry) {
      throw new Error("会话不存在");
    }
    entry.title = deriveTitle(title);
    await this.persist();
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
    const entry = this.index.sessions.find((session) => session.id === sessionId);
    if (!entry || entry.title !== fallbackTitle) {
      return null;
    }
    const title = normalizeGeneratedTitle(rawTitle);
    if (!title || title === entry.title) {
      return null;
    }
    entry.title = title;
    await this.persist();
    return title;
  }

  /** 删除会话摘要并返回新的 activeSessionId */
  async removeSession(sessionId: string): Promise<string | null> {
    this.index.sessions = this.index.sessions.filter((session) => session.id !== sessionId);
    if (this.index.activeSessionId === sessionId) {
      this.index.activeSessionId = this.index.sessions[0]?.id ?? null;
    }
    await this.persist();
    return this.index.activeSessionId;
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

  private async rebuild(): Promise<void> {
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
    await this.persist();
    this.log(`[sessions] 已重建索引：${sessions.length} 个会话`);
  }

  private sortSessions(): void {
    this.index.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.indexPath, {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: this.index.activeSessionId,
      sessions: this.index.sessions,
    });
  }
}
