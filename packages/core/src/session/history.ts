import type { ImageAttachment, ToolCall } from "@runfold/llm/contract";
import type { ChatMessage } from "../shared/messages.ts";
import type { ToolExecutionResult } from "../tool/types.ts";
import { buildUserPromptWithContext, normalizeContexts } from "./input.ts";
import type { SessionReplayEvent } from "./log.ts";

export interface ToolImageEntry {
  toolName: string;
  path?: string;
  imageCount: number;
}

/** read_file 等工具返回图片时，追加给模型的说明文本（图片本体放在同一条消息的 images 中） */
export function buildToolImageMessageContent(entries: readonly ToolImageEntry[]): string {
  const lines = entries.map(
    (entry) =>
      `- ${entry.toolName}${entry.path ? `（${entry.path}）` : ""}：${entry.imageCount} 张`,
  );
  return `以下是工具返回的图片内容：\n${lines.join("\n")}`;
}

export interface ToolImageGroup {
  toolName: string;
  path?: string;
  images: readonly ImageAttachment[];
}

/**
 * 工具返回图片时的合成 user 消息：OpenAI 兼容协议中 tool 消息只能带文本，
 * 图片统一放到所有 tool 消息之后的一条 user 消息里；没有图片时返回 undefined。
 */
export function buildToolImageMessage(
  groups: readonly ToolImageGroup[],
): ChatMessage | undefined {
  const withImages = groups.filter((group) => group.images.length > 0);
  if (withImages.length === 0) {
    return undefined;
  }
  return {
    role: "user",
    synthetic: "tool_image",
    content: buildToolImageMessageContent(
      withImages.map((group) => ({
        toolName: group.toolName,
        ...(group.path ? { path: group.path } : {}),
        imageCount: group.images.length,
      })),
    ),
    images: withImages.flatMap((group) => [...group.images]),
  };
}

export interface StepToolOutcome {
  call: ToolCall;
  result: ToolExecutionResult;
}

export interface StepMessagesInput {
  content: string;
  reasoning?: string;
  toolCalls?: readonly ToolCall[];
  outcomes?: readonly StepToolOutcome[];
}

/**
 * 一次 Step 的模型响应与工具结果 → 写入会话历史的模型消息序列。
 * 实时执行与日志回放共用这一处纯函数，避免两条链路各自拼装导致漂移。
 */
export function buildStepMessages(input: StepMessagesInput): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const toolCalls = input.toolCalls ?? [];
  messages.push({
    role: "assistant",
    content: input.content,
    ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    ...(toolCalls.length > 0 ? { toolCalls: [...toolCalls] } : {}),
  });
  const outcomes = input.outcomes ?? [];
  for (const outcome of outcomes) {
    messages.push({
      role: "tool",
      toolCallId: outcome.call.id,
      toolName: outcome.call.name,
      content: outcome.result.content,
    });
  }
  const imageMessage = buildToolImageMessage(
    outcomes.map((outcome) => ({
      toolName: outcome.call.name,
      ...(typeof outcome.call.arguments.path === "string"
        ? { path: outcome.call.arguments.path }
        : {}),
      images: outcome.result.images ?? [],
    })),
  );
  if (imageMessage) {
    messages.push(imageMessage);
  }
  return messages;
}

/** 由回放事件重建模型上下文（不含 system 消息）；与实时循环共用 buildStepMessages */
export function buildModelHistory(events: SessionReplayEvent[]): ChatMessage[] {
  const history: ChatMessage[] = [];
  for (const event of events) {
    if (event.type === "user") {
      history.push({
        role: "user",
        content: buildUserPromptWithContext(event.content, normalizeContexts(event.contexts)),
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
    history.push(
      ...buildStepMessages({
        content: event.content ?? "",
        ...(event.reasoning ? { reasoning: event.reasoning } : {}),
        toolCalls,
        outcomes: (event.toolCalls ?? []).map((tool) => {
          const images = (tool.images ?? []).filter(
            (image): image is ImageAttachment =>
              Boolean(image) && typeof (image as ImageAttachment).dataUrl === "string",
          );
          return {
            call: { id: tool.id, name: tool.name, arguments: tool.arguments },
            result: {
              ok: tool.status !== "error",
              content: tool.result,
              ...(images.length > 0 ? { images } : {}),
            },
          };
        }),
      }),
    );
  }
  return history;
}
