import {
  buildToolImageMessageContent,
  buildUserPromptWithContext,
  type ChatMessage,
  type ImageAttachment,
  type SessionEventRecord,
  type SessionReplayEvent,
  type SessionStepRecord,
  type SessionToolCallRecord,
} from "@native-agent/agent-core";
import { isRecord, normalizePersistedImages } from "./log-parser.ts";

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
