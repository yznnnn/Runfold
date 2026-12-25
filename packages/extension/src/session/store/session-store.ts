import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  SESSION_SCHEMA_VERSION,
  buildToolImageMessageContent,
  buildUserPromptWithContext,
  normalizeContexts,
  sniffImageMime,
  type ChatContextItem,
  type ChatMessage,
  type ImageAttachment,
  type PersistedUserImage,
  type SessionDetails,
  type SessionEventRecord,
  type SessionHeaderRecord,
  type SessionIndex,
  type SessionReplayEvent,
  type SessionStepRecord,
  type SessionSummary,
  type SessionToolCallLogRecord,
  type SessionToolCallRecord,
  type SessionTurnEndRecord,
  type SessionUserRecord,
  type TokenUsage,
  type TurnFinishReason,
} from "@native-agent/agent-core";
import {
  atomicWriteFile,
  atomicWriteJson,
  isSafeFileId,
  readJsonWithRetry,
  workspaceKey,
} from "../../storage";

const TITLE_MAX_LENGTH = 40;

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
const ASSET_NAME_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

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

interface ParsedLog {
  header: SessionHeaderRecord;
  events: SessionEventRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function deriveTitle(content: string): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, TITLE_MAX_LENGTH) : "新会话";
}

function normalizeGeneratedTitle(raw: string): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) {
    return null;
  }
  const cleaned = firstLine
    .replace(/^(title|标题)\s*[:：]\s*/i, "")
    .replace(/^[\s"'`“”‘’*#]+|[\s"'`“”‘’*#]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, TITLE_MAX_LENGTH) : null;
}

function normalizePositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function normalizePersistedImages(raw: unknown): PersistedUserImage[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const images = raw.flatMap((item): PersistedUserImage[] => {
    if (!isRecord(item) || typeof item.asset !== "string" || !ASSET_NAME_PATTERN.test(item.asset)) {
      return [];
    }
    const width = normalizePositiveInt(item.width);
    const height = normalizePositiveInt(item.height);
    return [
      {
        ...(typeof item.name === "string" && item.name ? { name: item.name.slice(0, 120) } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        asset: item.asset,
      },
    ];
  });
  return images.length > 0 ? images : undefined;
}

/** 把落盘的工具结果还原为回放/模型上下文使用的文本：结构化结果按原样格式化，旧版字符串保持不变 */
function normalizeToolResult(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw === undefined) {
    return "";
  }
  return JSON.stringify(raw, null, 2);
}

function normalizeToolCallItem(item: unknown): SessionToolCallRecord | null {
  if (
    !isRecord(item) ||
    typeof item.id !== "string" ||
    !item.id ||
    typeof item.name !== "string" ||
    !item.name
  ) {
    return null;
  }
  const argumentsValue = isRecord(item.arguments) ? item.arguments : {};
  const status = item.status === "error" ? "error" : "done";
  // 日志解析阶段把图片资产引用暂存在 images 字段，loadSession 时由 toReplayEvents 还原为 data URL
  const persistedImages = normalizePersistedImages(item.images);
  return {
    id: item.id,
    name: item.name,
    arguments: argumentsValue,
    status,
    result: normalizeToolResult(item.result),
    ...(persistedImages
      ? { images: persistedImages as unknown as SessionToolCallRecord["images"] }
      : {}),
    ...(typeof item.startedAt === "number" ? { startedAt: item.startedAt } : {}),
    ...(typeof item.endedAt === "number" ? { endedAt: item.endedAt } : {}),
  };
}

function normalizeToolCalls(raw: unknown): SessionToolCallRecord[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const calls = raw.flatMap((item): SessionToolCallRecord[] => {
    const call = normalizeToolCallItem(item);
    return call ? [call] : [];
  });
  return calls.length > 0 ? calls : undefined;
}

/** 落盘时把工具结果从 JSON 文本解析为结构化对象，避免二次转义；非 JSON 文本原样保留 */
function toStructuredResult(result: string): unknown {
  if (!result) {
    return {};
  }
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

function toToolCallLogRecord(
  turnId: string,
  stepIndex: number,
  tool: SessionToolCallRecord,
  images?: PersistedUserImage[],
): SessionToolCallLogRecord {
  return {
    type: "tool_call",
    turnId,
    stepIndex,
    id: tool.id,
    name: tool.name,
    arguments: tool.arguments,
    status: tool.status,
    result: toStructuredResult(tool.result),
    ...(images && images.length > 0 ? { images } : {}),
    ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
    ...(tool.endedAt !== undefined ? { endedAt: tool.endedAt } : {}),
  };
}

/** 把独立的 tool_call 记录合并回所属 Step；找不到所属 Step 时丢弃 */
function attachToolCallRecord(
  raw: Record<string, unknown>,
  events: SessionEventRecord[],
  log: (line: string) => void,
  label: string,
): void {
  const turnId = typeof raw.turnId === "string" ? raw.turnId : "";
  const stepIndex = asNumber(raw.stepIndex, -1);
  const call = normalizeToolCallItem(raw);
  if (!turnId || stepIndex < 0 || !call) {
    log(`[sessions] ${label} 存在无效的 tool_call 记录，已跳过`);
    return;
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "step" && event.turnId === turnId && event.index === stepIndex) {
      event.toolCalls = [...(event.toolCalls ?? []), call];
      return;
    }
  }
  log(`[sessions] ${label} 的 tool_call 未找到所属 Step（${turnId}#${stepIndex}），已跳过`);
}

function normalizeEventRecord(raw: Record<string, unknown>): SessionEventRecord | null {
  const turnId = typeof raw.turnId === "string" ? raw.turnId : null;
  if (!turnId) {
    return null;
  }
  switch (raw.type) {
    case "user": {
      const contexts = normalizeContexts(raw.contexts);
      return {
        type: "user",
        turnId,
        ts: asNumber(raw.ts),
        content: typeof raw.content === "string" ? raw.content : "",
        ...(normalizePersistedImages(raw.images)
          ? { images: normalizePersistedImages(raw.images) }
          : {}),
        ...(contexts.length > 0 ? { contexts } : {}),
      };
    }
    case "step": {
      const toolCalls = normalizeToolCalls(raw.toolCalls);
      return {
        type: "step",
        turnId,
        index: asNumber(raw.index),
        startedAt: asNumber(raw.startedAt),
        endedAt: asNumber(raw.endedAt),
        ...(typeof raw.reasoning === "string" && raw.reasoning ? { reasoning: raw.reasoning } : {}),
        ...(typeof raw.content === "string" && raw.content ? { content: raw.content } : {}),
        ...(toolCalls ? { toolCalls } : {}),
        ...(isRecord(raw.usage) ? { usage: raw.usage as unknown as TokenUsage } : {}),
        ...(typeof raw.generationMs === "number" && raw.generationMs >= 0
          ? { generationMs: raw.generationMs }
          : {}),
        ...(raw.interrupted === true ? { interrupted: true } : {}),
      };
    }
    case "turn_end": {
      const finishReason: TurnFinishReason =
        raw.finishReason === "max_steps" ||
        raw.finishReason === "aborted" ||
        raw.finishReason === "error"
          ? raw.finishReason
          : "completed";
      return {
        type: "turn_end",
        turnId,
        ts: asNumber(raw.ts),
        finishReason,
        ...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
        ...(isRecord(raw.meta)
          ? {
              meta: {
                model: typeof raw.meta.model === "string" ? raw.meta.model : "",
                elapsedMs: asNumber(raw.meta.elapsedMs),
                ...(typeof raw.meta.timestamp === "number"
                  ? { timestamp: raw.meta.timestamp }
                  : {}),
              },
            }
          : {}),
      };
    }
    default:
      return null;
  }
}

/** 解析单会话 JSONL；损坏的尾行丢弃，中间坏行跳过并记录日志 */
function parseLogFile(text: string, log: (line: string) => void, label: string): ParsedLog | null {
  const lines = text.split(/\r?\n/);
  let lastNonEmpty = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim()) {
      lastNonEmpty = i;
      break;
    }
  }
  let header: SessionHeaderRecord | null = null;
  const events: SessionEventRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (i === lastNonEmpty) {
        log(`[sessions] ${label} 最后一行不完整，已忽略：${message}`);
      } else {
        log(`[sessions] ${label} 第 ${i + 1} 行解析失败，已跳过：${message}`);
      }
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    if (!header) {
      if (parsed.type !== "session") {
        log(`[sessions] ${label} 缺少会话头，已跳过`);
        return null;
      }
      const schemaVersion = asNumber(parsed.schemaVersion, 1);
      if (schemaVersion > SESSION_SCHEMA_VERSION) {
        log(`[sessions] ${label} schemaVersion=${schemaVersion} 高于当前支持版本，尽力只读解析`);
      }
      header = {
        type: "session",
        schemaVersion,
        id: typeof parsed.id === "string" ? parsed.id : "",
        workspaceRoot: typeof parsed.workspaceRoot === "string" ? parsed.workspaceRoot : "",
        createdAt: asNumber(parsed.createdAt),
      };
      continue;
    }
    if (parsed.type === "session") {
      continue;
    }
    if (parsed.type === "tool_call") {
      attachToolCallRecord(parsed, events, log, label);
      continue;
    }
    const event = normalizeEventRecord(parsed);
    if (event) {
      events.push(event);
    }
  }
  if (!header) {
    return null;
  }
  return { header, events };
}

function summarizeLog(id: string, parsed: ParsedLog): SessionSummary {
  let updatedAt = parsed.header.createdAt;
  let stepCount = 0;
  let model = "";
  let title = "新会话";
  let titleResolved = false;
  for (const event of parsed.events) {
    if (event.type === "user") {
      updatedAt = Math.max(updatedAt, event.ts);
      if (!titleResolved) {
        title = deriveTitle(event.content);
        titleResolved = true;
      }
    } else if (event.type === "step") {
      stepCount += 1;
      updatedAt = Math.max(updatedAt, event.endedAt);
    } else {
      updatedAt = Math.max(updatedAt, event.ts);
      if (event.meta?.model) {
        model = event.meta.model;
      }
    }
  }
  return {
    id,
    title,
    createdAt: parsed.header.createdAt,
    updatedAt,
    model,
    stepCount,
  };
}

function normalizeSummary(raw: unknown): SessionSummary | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !isSafeFileId(raw.id)) {
    return null;
  }
  return {
    id: raw.id,
    title:
      typeof raw.title === "string" && raw.title.trim()
        ? raw.title.trim().slice(0, TITLE_MAX_LENGTH)
        : "新会话",
    createdAt: asNumber(raw.createdAt),
    updatedAt: asNumber(raw.updatedAt),
    model: typeof raw.model === "string" ? raw.model : "",
    stepCount: Math.max(0, Math.floor(asNumber(raw.stepCount))),
  };
}

/** 由回放事件重建模型上下文（不含 system 消息） */
export function buildModelHistory(events: SessionReplayEvent[]): ChatMessage[] {
  const history: ChatMessage[] = [];
  for (const event of events) {
    if (event.type === "user") {
      history.push({
        role: "user",
        content: buildUserPromptWithContext(event.content, event.contexts),
        ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
      });
      continue;
    }
    if (event.type !== "step") {
      continue;
    }
    // 中断的 Step 可能与 toolCalls 不配对，不进入模型上下文
    if (event.interrupted) {
      continue;
    }
    const toolCalls = (event.toolCalls ?? []).map((tool) => ({
      id: tool.id,
      name: tool.name,
      arguments: tool.arguments,
    }));
    history.push({
      role: "assistant",
      content: event.content ?? "",
      ...(event.reasoning ? { reasoning: event.reasoning } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    });
    const toolImageEntries: Array<{
      toolName: string;
      path?: string;
      images: ImageAttachment[];
    }> = [];
    for (const tool of event.toolCalls ?? []) {
      history.push({
        role: "tool",
        toolCallId: tool.id,
        toolName: tool.name,
        content: tool.result,
      });
      const images = (tool.images ?? []).filter(
        (image): image is ImageAttachment =>
          Boolean(image) && typeof (image as ImageAttachment).dataUrl === "string",
      );
      if (images.length > 0) {
        toolImageEntries.push({
          toolName: tool.name,
          ...(typeof tool.arguments.path === "string" ? { path: tool.arguments.path } : {}),
          images,
        });
      }
    }
    // 与 AgentSession 实时链路保持一致：工具图片放在所有 tool 消息之后的一条 user 消息里
    if (toolImageEntries.length > 0) {
      history.push({
        role: "user",
        synthetic: "tool_image",
        content: buildToolImageMessageContent(
          toolImageEntries.map((entry) => ({
            toolName: entry.toolName,
            ...(entry.path ? { path: entry.path } : {}),
            imageCount: entry.images.length,
          })),
        ),
        images: toolImageEntries.flatMap((entry) => entry.images),
      });
    }
  }
  return history;
}

export class SessionStore {
  private readonly workspaceRoot: string;
  private readonly rootDir: string;
  private readonly indexPath: string;
  private index: SessionIndex;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    workspaceRoot: string | undefined,
    private readonly log: (line: string) => void,
  ) {
    this.workspaceRoot = workspaceRoot ?? "";
    this.rootDir = path.join(dataDir, "sessions", workspaceKey(workspaceRoot));
    this.indexPath = path.join(this.rootDir, "index.json");
    this.index = {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: null,
      sessions: [],
    };
  }

  async init(): Promise<void> {
    await this.enqueue(() => this.initInternal());
  }

  getActiveSessionId(): string | null {
    return this.index.activeSessionId;
  }

  listSessions(): SessionSummary[] {
    return this.index.sessions.map((session) => ({ ...session }));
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
        const asset = await this.saveAssetInternal(sessionId, image);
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
      let created = false;
      let entry = this.index.sessions.find((session) => session.id === sessionId);
      if (!entry) {
        created = true;
        entry = {
          id: sessionId,
          title: fallbackTitle,
          createdAt: input.ts,
          updatedAt: input.ts,
          model: "",
          stepCount: 0,
        };
        this.index.sessions.push(entry);
      } else {
        entry.updatedAt = Math.max(entry.updatedAt, input.ts);
      }
      this.index.activeSessionId = sessionId;
      this.sortSessions();
      await this.persistIndex();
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
          const asset = await this.saveAssetInternal(sessionId, image);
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
      const entry = this.index.sessions.find((session) => session.id === sessionId);
      if (entry) {
        entry.stepCount += 1;
        entry.updatedAt = Math.max(entry.updatedAt, record.endedAt);
      }
    });
  }

  async appendTurnEnd(sessionId: string, record: SessionTurnEndRecord): Promise<void> {
    await this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const file = this.sessionFile(sessionId);
      await fs.mkdir(this.rootDir, { recursive: true });
      await fs.appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
      const entry = this.index.sessions.find((session) => session.id === sessionId);
      if (entry) {
        entry.updatedAt = Math.max(entry.updatedAt, record.ts);
        if (record.meta?.model) {
          entry.model = record.meta.model;
        }
      }
      this.sortSessions();
      await this.persistIndex();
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
    const events = await this.toReplayEvents(sessionId, parsed.events);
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
        if (!this.index.sessions.some((session) => session.id === sessionId)) {
          throw new Error("会话不存在");
        }
      }
      if (this.index.activeSessionId === sessionId) {
        return;
      }
      this.index.activeSessionId = sessionId;
      await this.persistIndex();
    });
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const entry = this.index.sessions.find((session) => session.id === sessionId);
      if (!entry) {
        throw new Error("会话不存在");
      }
      entry.title = deriveTitle(title);
      await this.persistIndex();
    });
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
    return this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const entry = this.index.sessions.find((session) => session.id === sessionId);
      if (!entry || entry.title !== fallbackTitle) {
        return null;
      }
      const title = normalizeGeneratedTitle(rawTitle);
      if (!title || title === entry.title) {
        return null;
      }
      entry.title = title;
      await this.persistIndex();
      return title;
    });
  }

  async deleteSession(sessionId: string): Promise<string | null> {
    return this.enqueue(async () => {
      this.assertSessionId(sessionId);
      const exists =
        this.index.sessions.some((session) => session.id === sessionId) ||
        (await fileExists(this.sessionFile(sessionId)));
      if (!exists) {
        throw new Error("会话不存在");
      }
      await fs.rm(this.sessionFile(sessionId), { force: true });
      await fs.rm(this.assetsDir(sessionId), { recursive: true, force: true });
      this.index.sessions = this.index.sessions.filter((session) => session.id !== sessionId);
      if (this.index.activeSessionId === sessionId) {
        this.index.activeSessionId = this.index.sessions[0]?.id ?? null;
      }
      await this.persistIndex();
      return this.index.activeSessionId;
    });
  }

  private async initInternal(): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true });
    const result = await readJsonWithRetry<SessionIndex>(this.indexPath, this.log);
    if (result.status === "ok" && this.isValidIndex(result.value)) {
      if (result.value.schemaVersion !== undefined && result.value.schemaVersion > SESSION_SCHEMA_VERSION) {
        this.log("[sessions] 索引 schemaVersion 高于当前支持版本，尽力只读解析");
      }
      const normalized = this.normalizeIndex(result.value);
      const previousActive =
        typeof result.value.activeSessionId === "string" ? result.value.activeSessionId : null;
      const resolved = this.resolveActiveId(normalized, previousActive);
      normalized.activeSessionId = resolved;
      this.index = normalized;
      if (previousActive !== resolved) {
        await this.persistIndex();
      }
      return;
    }
    if (result.status === "error") {
      this.log("[sessions] 会话索引损坏，正在扫描会话日志重建");
    }
    await this.rebuildIndexInternal();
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

  private async rebuildIndexInternal(): Promise<void> {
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
    await this.persistIndex();
    this.log(`[sessions] 已重建索引：${sessions.length} 个会话`);
  }

  private sortSessions(): void {
    this.index.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async persistIndex(): Promise<void> {
    await atomicWriteJson(this.indexPath, {
      schemaVersion: SESSION_SCHEMA_VERSION,
      workspaceRoot: this.workspaceRoot,
      activeSessionId: this.index.activeSessionId,
      sessions: this.index.sessions,
    });
  }

  private async saveAssetInternal(sessionId: string, image: ImageAttachment): Promise<string | null> {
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
    const dir = this.assetsDir(sessionId);
    const target = path.join(dir, asset);
    if (await fileExists(target)) {
      return asset;
    }
    await fs.mkdir(dir, { recursive: true });
    await atomicWriteFile(target, bytes);
    return asset;
  }

  private async readAsset(sessionId: string, asset: string): Promise<string | null> {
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

  private async toReplayEvents(
    sessionId: string,
    events: SessionEventRecord[],
  ): Promise<SessionReplayEvent[]> {
    const replay: SessionReplayEvent[] = [];
    for (const event of events) {
      if (event.type === "step") {
        if (!event.toolCalls || event.toolCalls.length === 0) {
          replay.push(event);
          continue;
        }
        const toolCalls: SessionToolCallRecord[] = [];
        for (const tool of event.toolCalls) {
          const rawImages: unknown = tool.images;
          if (!Array.isArray(rawImages) || rawImages.length === 0) {
            toolCalls.push(tool);
            continue;
          }
          const hydrated: ImageAttachment[] = [];
          for (const entry of rawImages) {
            if (!isRecord(entry)) {
              continue;
            }
            const dataUrl = typeof entry.dataUrl === "string" ? entry.dataUrl : null;
            if (dataUrl) {
              hydrated.push(entry as unknown as ImageAttachment);
              continue;
            }
            const ref = normalizePersistedImages([entry])?.[0];
            if (!ref) {
              continue;
            }
            const loaded = await this.readAsset(sessionId, ref.asset);
            if (!loaded) {
              continue;
            }
            hydrated.push({
              dataUrl: loaded,
              ...(ref.name ? { name: ref.name } : {}),
              ...(ref.width !== undefined ? { width: ref.width } : {}),
              ...(ref.height !== undefined ? { height: ref.height } : {}),
            });
          }
          const rest: SessionToolCallRecord = { ...tool };
          delete rest.images;
          toolCalls.push({ ...rest, ...(hydrated.length > 0 ? { images: hydrated } : {}) });
        }
        const stepRest: SessionStepRecord = { ...event };
        delete stepRest.toolCalls;
        replay.push({ ...stepRest, toolCalls });
        continue;
      }
      if (event.type !== "user") {
        replay.push(event);
        continue;
      }
      const images: ImageAttachment[] = [];
      for (const image of event.images ?? []) {
        const dataUrl = await this.readAsset(sessionId, image.asset);
        if (dataUrl) {
          images.push({
            dataUrl,
            ...(image.name ? { name: image.name } : {}),
            ...(image.width !== undefined ? { width: image.width } : {}),
            ...(image.height !== undefined ? { height: image.height } : {}),
          });
        }
      }
      replay.push({
        type: "user",
        turnId: event.turnId,
        ts: event.ts,
        content: event.content,
        ...(images.length > 0 ? { images } : {}),
        ...(event.contexts && event.contexts.length > 0 ? { contexts: event.contexts } : {}),
      });
    }
    return replay;
  }

  private assertSessionId(sessionId: string): void {
    if (!isSafeFileId(sessionId)) {
      throw new Error("非法的会话标识");
    }
  }

  private sessionFile(sessionId: string): string {
    return path.join(this.rootDir, `${sessionId}.jsonl`);
  }

  private assetsDir(sessionId: string): string {
    return path.join(this.rootDir, `${sessionId}.assets`);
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
