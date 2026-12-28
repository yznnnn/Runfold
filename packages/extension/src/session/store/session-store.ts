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
import { isSafeFileId, workspaceKey } from "../../storage.ts";
import { AttachmentStore } from "./attachments.ts";
import {
  buildModelHistory,
  deriveTitle,
  normalizePositiveInt,
  parseLogFile,
  toReplayEvents,
  toToolCallLogRecord,
} from "./log-format.ts";
import { SessionIndexStore } from "./session-index.ts";

export { buildModelHistory };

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

/**
 * 会话存储门面：串联写队列、JSONL 追加与会话读取，
 * 日志格式/回放委托 log-format，附件读写委托 AttachmentStore，索引状态委托 SessionIndexStore。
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
  ) {
    if (!isSafeFileId(machineKey)) {
      throw new Error("非法的机器标识");
    }
    this.workspaceRoot = workspaceRoot ?? "";
    this.rootDir = path.join(
      dataDir,
      "sessions",
      "machines",
      machineKey,
      workspaceKey(workspaceRoot),
    );
    this.attachments = new AttachmentStore(this.rootDir, log);
    this.index = new SessionIndexStore(this.rootDir, this.workspaceRoot, log);
  }

  async init(): Promise<void> {
    await this.enqueue(() => this.index.init());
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
      const persistedImages: PersistedUserImage[] = [];
      for (const image of input.images ?? []) {
        const asset = await this.attachments.save(sessionId, image);
        if (asset) {
          persistedImages.push({
            ...(image.name ? { name: image.name.slice(0, 120) } : {}),
            ...(normalizePositiveInt(image.width) !== undefined
              ? { width: normalizePositiveInt(image.width) }
              : {}),
            ...(normalizePositiveInt(image.height) !== undefined
              ? { height: normalizePositiveInt(image.height) }
              : {}),
            asset,
          });
        }
      }
      const file = this.sessionFile(sessionId);
      await fs.mkdir(this.rootDir, { recursive: true });
      const lines: string[] = [];
      if (!(await fileExists(file))) {
        const header: SessionHeaderRecord = {
          type: "session",
          schemaVersion: SESSION_SCHEMA_VERSION,
          id: sessionId,
          workspaceRoot: this.workspaceRoot,
          createdAt: input.ts,
        };
        lines.push(JSON.stringify(header));
      }
      const contexts = normalizeContexts(input.contexts);
      const record: SessionUserRecord = {
        type: "user",
        turnId: input.turnId,
        ts: input.ts,
        content: input.content,
        ...(persistedImages.length > 0 ? { images: persistedImages } : {}),
        ...(contexts.length > 0 ? { contexts } : {}),
      };
      lines.push(JSON.stringify(record));
      await fs.appendFile(file, `${lines.join("\n")}\n`, "utf8");

      const fallbackTitle = deriveTitle(input.content);
      const created = await this.index.applyUserAppend(sessionId, input.ts, fallbackTitle);
      return { created, fallbackTitle };
    });
  }

  async appendStep(sessionId: string, record: SessionStepRecord): Promise<void> {
    await this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const file = this.sessionFile(sessionId);
      await fs.mkdir(this.rootDir, { recursive: true });
      // Step 正文与工具结果分行写入：每个工具调用一条 tool_call 记录，避免单行过长
      const { toolCalls, ...stepFields } = record;
      const lines = [JSON.stringify(stepFields)];
      for (const tool of toolCalls ?? []) {
        const persistedImages: PersistedUserImage[] = [];
        for (const image of tool.images ?? []) {
          const asset = await this.attachments.save(sessionId, image);
          if (asset) {
            persistedImages.push({
              ...(image.name ? { name: image.name.slice(0, 120) } : {}),
              ...(normalizePositiveInt(image.width) !== undefined
                ? { width: normalizePositiveInt(image.width) }
                : {}),
              ...(normalizePositiveInt(image.height) !== undefined
                ? { height: normalizePositiveInt(image.height) }
                : {}),
              asset,
            });
          }
        }
        lines.push(
          JSON.stringify(
            toToolCallLogRecord(
              record.turnId,
              record.index,
              tool,
              persistedImages.length > 0 ? persistedImages : undefined,
            ),
          ),
        );
      }
      await fs.appendFile(file, `${lines.join("\n")}\n`, "utf8");
      this.index.recordStepAppend(sessionId, record.endedAt);
    });
  }

  async appendTurnEnd(sessionId: string, record: SessionTurnEndRecord): Promise<void> {
    await this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const file = this.sessionFile(sessionId);
      await fs.mkdir(this.rootDir, { recursive: true });
      await fs.appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
      await this.index.recordTurnEnd(sessionId, record.ts, record.meta?.model);
    });
  }

  async loadSession(sessionId: string): Promise<LoadedSession | null> {
    if (!isSafeFileId(sessionId)) {
      return null;
    }
    const file = this.sessionFile(sessionId);
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      this.log(
        `[sessions] 读取会话 ${sessionId} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    const parsed = parseLogFile(text, this.log, `${sessionId}.jsonl`);
    if (!parsed) {
      return null;
    }
    const events = await toReplayEvents(parsed.events, (asset) =>
      this.attachments.read(sessionId, asset),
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
      await fs.rm(this.sessionFile(sessionId), { force: true });
      await this.attachments.remove(sessionId);
      return this.index.removeSession(sessionId);
    });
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
