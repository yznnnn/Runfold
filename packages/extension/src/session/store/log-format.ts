import {
  SESSION_SCHEMA_VERSION,
  buildToolImageMessageContent,
  buildUserPromptWithContext,
  normalizeContexts,
  type ChatMessage,
  type ImageAttachment,
  type PersistedUserImage,
  type SessionEventRecord,
  type SessionHeaderRecord,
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
import { isSafeFileId } from "../../storage";

const TITLE_MAX_LENGTH = 40;

export const ASSET_NAME_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

export interface ParsedLog {
  header: SessionHeaderRecord;
  events: SessionEventRecord[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function deriveTitle(content: string): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, TITLE_MAX_LENGTH) : "新会话";
}

export function normalizeGeneratedTitle(raw: string): string | null {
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

export function normalizePositiveInt(value: unknown): number | undefined {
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

export function toToolCallLogRecord(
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
export function parseLogFile(
  text: string,
  log: (line: string) => void,
  label: string,
): ParsedLog | null {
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

export function summarizeLog(id: string, parsed: ParsedLog): SessionSummary {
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

export function normalizeSummary(raw: unknown): SessionSummary | null {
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

/** 把日志事件还原为回放事件：读取附件资产并替换为 data URL */
export async function toReplayEvents(
  events: SessionEventRecord[],
  readAsset: (asset: string) => Promise<string | null>,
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
          const loaded = await readAsset(ref.asset);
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
      const dataUrl = await readAsset(image.asset);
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
