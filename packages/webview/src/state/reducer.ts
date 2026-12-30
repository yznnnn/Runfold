import type { AgentEvent } from "@runfold/agent-core";
import { buildUiStateFromEvents } from "./replay.ts";
import {
  INITIAL_STATE,
  emptyStep,
  type Action,
  type UiAssistantMessage,
  type UiAssistantStep,
  type UiState,
  type UiToolCall,
} from "./types.ts";

function createAssistant(state: UiState, startedAt = Date.now()): { state: UiState; id: string } {
  const seq = state.seq + 1;
  const id = `a-${seq}`;
  const message: UiAssistantMessage = {
    id,
    role: "assistant",
    steps: [emptyStep(startedAt)],
    streaming: true,
  };
  return {
    state: {
      ...state,
      seq,
      messages: [...state.messages, message],
      activeAssistantId: id,
      busy: true,
    },
    id,
  };
}

function ensureActive(state: UiState): { state: UiState; id: string } {
  if (state.activeAssistantId) {
    return { state, id: state.activeAssistantId };
  }
  return createAssistant(state);
}

function updateAssistant(
  state: UiState,
  id: string,
  updater: (message: UiAssistantMessage) => UiAssistantMessage,
): UiState {
  return {
    ...state,
    messages: state.messages.map((message) =>
      message.id === id && message.role === "assistant" ? updater(message) : message,
    ),
  };
}

function updateLastStep(
  message: UiAssistantMessage,
  updater: (step: UiAssistantStep) => UiAssistantStep,
): UiAssistantMessage {
  const steps = message.steps.length > 0 ? message.steps : [emptyStep()];
  const last = steps[steps.length - 1]!;
  return { ...message, steps: [...steps.slice(0, -1), updater(last)] };
}

function closeLastStep(message: UiAssistantMessage, endedAt: number): UiAssistantMessage {
  if (message.steps.length === 0) {
    return message;
  }
  const last = message.steps[message.steps.length - 1]!;
  if (last.endedAt !== undefined) {
    return message;
  }
  return { ...message, steps: [...message.steps.slice(0, -1), { ...last, endedAt }] };
}

function applyAgentEvent(state: UiState, event: AgentEvent): UiState {
  switch (event.type) {
    case "assistant_start": {
      // 同一 turn 内的新 step 追加到当前助手消息，不新建消息
      const now = Date.now();
      if (!state.activeAssistantId) {
        return createAssistant(state, now).state;
      }
      return updateAssistant(state, state.activeAssistantId, (message) => {
        const closed = closeLastStep(message, now);
        return { ...closed, steps: [...closed.steps, emptyStep(now)], streaming: true };
      });
    }
    case "reasoning_delta": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) => ({
        ...updateLastStep(message, (step) => ({
          ...step,
          reasoning: step.reasoning + event.delta,
        })),
        streaming: true,
      }));
    }
    case "text_delta": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) => ({
        ...updateLastStep(message, (step) => ({
          ...step,
          content: step.content + event.delta,
        })),
        streaming: true,
      }));
    }
    case "step_usage": {
      const now = Date.now();
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) =>
        updateLastStep(message, (step) => ({
          ...step,
          usage: event.usage,
          ...(step.startedAt !== undefined
            ? { generationMs: Math.max(0, now - step.startedAt) }
            : {}),
        })),
      );
    }
    case "tool_start": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) =>
        updateLastStep(message, (step) => {
          const card: UiToolCall = {
            callId: event.call.id,
            name: event.call.name,
            argsText: JSON.stringify(event.call.arguments, null, 2),
            status: "running",
            ...(event.permission ? { permission: event.permission } : {}),
            startedAt: Date.now(),
          };
          const index = step.toolCalls.findIndex((tool) => tool.callId === event.call.id);
          const toolCalls =
            index >= 0
              ? step.toolCalls.map((tool, i) => (i === index ? card : tool))
              : [...step.toolCalls, card];
          return { ...step, toolCalls };
        }),
      );
    }
    case "tool_result": {
      const { state: next, id } = ensureActive(state);
      const now = Date.now();
      return updateAssistant(next, id, (message) =>
        updateLastStep(message, (step) => {
          const status: UiToolCall["status"] = event.ok ? "done" : "error";
          const index = step.toolCalls.findIndex((tool) => tool.callId === event.callId);
          const images = event.images && event.images.length > 0 ? event.images : undefined;
          const toolCalls =
            index >= 0
              ? step.toolCalls.map((tool, i) =>
                  i === index
                    ? {
                        ...tool,
                        status,
                        result: event.content,
                        ...(images ? { images } : {}),
                        endedAt: now,
                      }
                    : tool,
                )
              : [
                  ...step.toolCalls,
                  {
                    callId: event.callId,
                    name: event.name,
                    argsText: "（操作未执行）",
                    status,
                    result: event.content,
                    ...(images ? { images } : {}),
                  } satisfies UiToolCall,
                ];
          return { ...step, toolCalls };
        }),
      );
    }
    case "done": {
      let next = state;
      if (state.activeAssistantId) {
        const now = Date.now();
        next = updateAssistant(next, state.activeAssistantId, (message) => ({
          ...closeLastStep(message, now),
          streaming: false,
          ...(event.meta ? { meta: event.meta } : {}),
        }));
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    case "aborted": {
      let next = state;
      if (state.activeAssistantId) {
        next = updateAssistant(next, state.activeAssistantId, (message) => {
          const hasOutput = message.steps.some(
            (step) => step.content.length > 0 || step.toolCalls.length > 0,
          );
          const stoppedMessage = hasOutput
            ? message
            : updateLastStep(message, (step) => ({
                ...step,
                content: step.content || "（已停止）",
              }));
          return {
            ...closeLastStep(stoppedMessage, Date.now()),
            streaming: false,
            ...(event.meta ? { meta: event.meta } : {}),
          };
        });
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    case "error": {
      let next = state;
      if (state.activeAssistantId) {
        const now = Date.now();
        next = updateAssistant(next, state.activeAssistantId, (message) => ({
          ...closeLastStep(message, now),
          streaming: false,
          error: event.message,
          ...(event.meta ? { meta: event.meta } : {}),
        }));
      } else {
        const seq = state.seq + 1;
        next = {
          ...state,
          seq,
          messages: [
            ...state.messages,
            {
              id: `a-${seq}`,
              role: "assistant",
              steps: [],
              streaming: false,
              error: event.message,
              ...(event.meta ? { meta: event.meta } : {}),
            },
          ],
        };
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    default:
      return state;
  }
}

export function reducer(state: UiState, action: Action): UiState {
  switch (action.type) {
    case "local_submit": {
      const seq = state.seq + 1;
      return {
        ...state,
        seq,
        messages: [
          ...state.messages,
          {
            id: `u-${seq}`,
            role: "user",
            content: action.text,
            timestamp: action.timestamp,
            ...(action.requestId ? { requestId: action.requestId } : {}),
            ...(action.images && action.images.length > 0 ? { images: action.images } : {}),
            ...(action.contexts && action.contexts.length > 0
              ? { contexts: action.contexts }
              : {}),
          },
        ],
        activeAssistantId: null,
        pendingApprovals: [],
        busy: true,
      };
    }
    case "prompt_rejected": {
      // 宿主拒绝了本次提交：撤销对应的乐观用户消息。
      // 仅当列表末尾既没有流式中的助手消息、也没有其它待回应的用户消息时才解除忙碌，
      // 避免并发提交被拒时提前解锁仍在运行的输入区。
      const messages = state.messages.filter(
        (message) => message.role !== "user" || message.requestId !== action.requestId,
      );
      const last = messages[messages.length - 1];
      const stillRunning =
        (last?.role === "assistant" && last.streaming) || last?.role === "user";
      return { ...state, messages, busy: stillRunning ? state.busy : false };
    }
    case "local_reset":
      return { ...INITIAL_STATE, seq: state.seq + 1 };
    case "load_session": {
      const built = buildUiStateFromEvents(action.events);
      return { ...built, busy: state.busy };
    }
    case "sync_busy":
      return { ...state, busy: action.busy };
    case "approval_request":
      return {
        ...state,
        busy: true,
        pendingApprovals: [
          ...state.pendingApprovals.filter((request) => request.id !== action.request.id),
          action.request,
        ],
      };
    case "approval_resolved":
      return {
        ...state,
        pendingApprovals: state.pendingApprovals.filter(
          (request) => request.id !== action.requestId,
        ),
      };
    case "agent_event":
      return applyAgentEvent(state, action.event);
    default:
      return state;
  }
}
