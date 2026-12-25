import type { SessionReplayEvent } from "@native-agent/agent-core/session-log";
import {
  INITIAL_STATE,
  emptyStep,
  type UiAssistantMessage,
  type UiMessage,
  type UiState,
} from "./types.ts";

/** 从持久化会话日志重建界面状态 */
export function buildUiStateFromEvents(events: SessionReplayEvent[]): UiState {
  let seq = 0;
  const messages: UiMessage[] = [];
  const assistants = new Map<string, UiAssistantMessage>();

  const ensureAssistant = (turnId: string): UiAssistantMessage => {
    let assistant = assistants.get(turnId);
    if (!assistant) {
      seq += 1;
      assistant = { id: `a-${seq}`, role: "assistant", steps: [], streaming: false };
      assistants.set(turnId, assistant);
      messages.push(assistant);
    }
    return assistant;
  };

  for (const event of events) {
    if (event.type === "user") {
      seq += 1;
      messages.push({
        id: `u-${seq}`,
        role: "user",
        content: event.content,
        timestamp: event.ts,
        ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
        ...(event.contexts && event.contexts.length > 0 ? { contexts: event.contexts } : {}),
      });
      continue;
    }
    if (event.type === "step") {
      const assistant = ensureAssistant(event.turnId);
      const generationMs =
        typeof event.generationMs === "number"
          ? event.generationMs
          : event.usage &&
              (event.toolCalls ?? []).length === 0 &&
              event.endedAt >= event.startedAt
            ? event.endedAt - event.startedAt
            : undefined;
      assistant.steps.push({
        reasoning: event.reasoning ?? "",
        content: event.content ?? "",
        toolCalls: (event.toolCalls ?? []).map((tool) => ({
          callId: tool.id,
          name: tool.name,
          argsText: JSON.stringify(tool.arguments ?? {}, null, 2),
          status: tool.status,
          result: tool.result,
          ...(tool.images && tool.images.length > 0 ? { images: tool.images } : {}),
          ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
          ...(tool.endedAt !== undefined ? { endedAt: tool.endedAt } : {}),
        })),
        ...(event.usage ? { usage: event.usage } : {}),
        ...(generationMs !== undefined && generationMs >= 0 ? { generationMs } : {}),
        startedAt: event.startedAt,
        endedAt: event.endedAt,
      });
      continue;
    }
    // turn_end
    const assistant =
      assistants.get(event.turnId) ??
      (event.finishReason === "error" || event.finishReason === "aborted"
        ? ensureAssistant(event.turnId)
        : undefined);
    if (!assistant) {
      continue;
    }
    if (event.finishReason === "aborted") {
      const hasOutput = assistant.steps.some(
        (step) => step.content.length > 0 || step.toolCalls.length > 0,
      );
      if (!hasOutput) {
        if (assistant.steps.length === 0) {
          assistant.steps.push(emptyStep(event.ts));
        }
        const last = assistant.steps[assistant.steps.length - 1]!;
        if (!last.content) {
          assistant.steps[assistant.steps.length - 1] = { ...last, content: "（已停止）" };
        }
      }
    }
    if (event.error) {
      assistant.error = event.error;
    }
    if (event.meta) {
      assistant.meta = event.meta;
    }
    assistant.streaming = false;
  }

  return { ...INITIAL_STATE, seq, messages };
}
