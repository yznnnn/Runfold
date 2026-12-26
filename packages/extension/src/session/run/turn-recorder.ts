import type * as vscode from "vscode";
import type {
  AgentEvent,
  ImageAttachment,
  SessionStepRecord,
  SessionToolCallRecord,
  SessionTurnEndRecord,
  TokenUsage,
  TurnMeta,
} from "@native-agent/agent-core";
import type { WebviewViewHost } from "../../webview-view-host";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { SessionStore } from "../store/session-store";

const MAX_UI_TOOL_RESULT = 12000;

interface BuildingToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status?: "done" | "error";
  result?: string;
  images?: ImageAttachment[];
  startedAt?: number;
  endedAt?: number;
}

interface BuildingStep {
  index: number;
  startedAt: number;
  reasoning: string;
  content: string;
  toolCalls: BuildingToolCall[];
  usage?: TokenUsage;
  generationMs?: number;
}

export interface TurnRecorderOptions {
  runtime: SessionRuntime;
  sessionId: string;
  startedAt: number;
  output: vscode.OutputChannel;
  sessionStore: SessionStore;
  viewHost: WebviewViewHost;
}

/**
 * 单轮运行的事件记录器：把 AgentEvent 聚合为持久化的 step / turn_end 记录，
 * 并同步转发 UI 事件，保证会话日志与界面状态来自同一份事件流。
 */
export class TurnRecorder {
  private turnId = "";
  private modelLabel = "";
  private ended = false;
  private currentStep: BuildingStep | undefined;
  /** 终止事件在运行层完成落盘并解除忙碌后再转发，避免前端先解除忙碌导致提交被拒 */
  private terminalEvent: AgentEvent | undefined;
  private readonly persistTasks: Promise<void>[] = [];
  private persistenceWarned = false;

  constructor(private readonly options: TurnRecorderOptions) {}

  begin(turnId: string, modelLabel: string): void {
    this.turnId = turnId;
    this.modelLabel = modelLabel;
  }

  reportPersistError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.options.output.appendLine(`[storage] 写入会话失败：${message}`);
    if (!this.persistenceWarned) {
      this.persistenceWarned = true;
      this.options.viewHost.postToRuntime(this.options.runtime, {
        type: "notice",
        level: "error",
        message: `持久化写入失败：${message}。本次对话仍可继续，但重启后可能丢失记录。`,
      });
    }
  }

  /** 等待本轮所有异步落盘任务结束 */
  async flush(): Promise<void> {
    await Promise.allSettled(this.persistTasks);
  }

  /** 由运行层在确认可以接收下一轮后调用，转发生效的终止事件 */
  releaseTerminal(): void {
    const event = this.terminalEvent;
    if (!event) {
      return;
    }
    this.terminalEvent = undefined;
    this.postEvent(event);
  }

  /** 运行流程自身抛错时补发错误事件并收尾当前步骤 */
  fail(message: string): void {
    const finishedAt = Date.now();
    this.handleEvent({
      type: "error",
      message,
      meta: {
        model: this.modelLabel || "未知模型",
        elapsedMs: finishedAt - this.options.startedAt,
        timestamp: finishedAt,
      },
    });
  }

  handleEvent(event: AgentEvent): void {
    const now = Date.now();
    let outputEvent: AgentEvent = event;
    let persistedMeta: TurnMeta | undefined;
    if (event.type === "done" || event.type === "aborted" || event.type === "error") {
      persistedMeta = event.meta ?? {
        model: this.modelLabel || "未知模型",
        elapsedMs: now - this.options.startedAt,
        timestamp: now,
      };
      outputEvent = { ...event, meta: persistedMeta };
    }

    switch (event.type) {
      case "assistant_start": {
        this.closeStep(now, false);
        this.currentStep = {
          index: event.step,
          startedAt: now,
          reasoning: "",
          content: "",
          toolCalls: [],
        };
        break;
      }
      case "reasoning_delta": {
        this.ensureStep(now).reasoning += event.delta;
        break;
      }
      case "text_delta": {
        this.ensureStep(now).content += event.delta;
        break;
      }
      case "step_usage": {
        const step = this.ensureStep(now);
        step.usage = event.usage;
        step.generationMs = Math.max(0, now - step.startedAt);
        break;
      }
      case "tool_start": {
        const step = this.ensureStep(now);
        const existing = step.toolCalls.find((tool) => tool.id === event.call.id);
        if (existing) {
          existing.name = event.call.name;
          existing.arguments = event.call.arguments;
          existing.startedAt = now;
        } else {
          step.toolCalls.push({
            id: event.call.id,
            name: event.call.name,
            arguments: event.call.arguments,
            startedAt: now,
          });
        }
        break;
      }
      case "tool_result": {
        const step = this.ensureStep(now);
        const status: "done" | "error" = event.ok ? "done" : "error";
        const existing = step.toolCalls.find((tool) => tool.id === event.callId);
        if (existing) {
          existing.status = status;
          existing.result = event.content;
          if (event.images && event.images.length > 0) {
            existing.images = event.images;
          }
          if (event.arguments) {
            existing.arguments = event.arguments;
          }
          existing.endedAt = now;
        } else {
          step.toolCalls.push({
            id: event.callId,
            name: event.name,
            arguments: event.arguments ?? {},
            status,
            result: event.content,
            ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
            endedAt: now,
          });
        }
        break;
      }
      case "done": {
        this.closeStep(now, false);
        this.persistTurnEnd(persistedMeta?.timestamp ?? now, event.finishReason, undefined, persistedMeta);
        break;
      }
      case "aborted": {
        this.closeStep(now, true);
        this.persistTurnEnd(persistedMeta?.timestamp ?? now, "aborted", undefined, persistedMeta);
        break;
      }
      case "error": {
        this.closeStep(now, true);
        this.persistTurnEnd(
          persistedMeta?.timestamp ?? now,
          "error",
          event.message,
          persistedMeta,
        );
        break;
      }
    }

    if (outputEvent.type === "done" || outputEvent.type === "aborted" || outputEvent.type === "error") {
      this.terminalEvent = outputEvent;
      return;
    }
    this.postEvent(outputEvent);
  }

  private postEvent(outputEvent: AgentEvent): void {
    if (outputEvent.type === "tool_result" && outputEvent.content.length > MAX_UI_TOOL_RESULT) {
      this.options.viewHost.postToRuntime(this.options.runtime, {
        type: "agent_event",
        event: {
          ...outputEvent,
          content: `${outputEvent.content.slice(0, MAX_UI_TOOL_RESULT)}\n…(结果已截断)`,
        },
      });
      return;
    }
    this.options.viewHost.postToRuntime(this.options.runtime, {
      type: "agent_event",
      event: outputEvent,
    });
  }

  private ensureStep(now: number): BuildingStep {
    if (!this.currentStep) {
      this.currentStep = { index: 0, startedAt: now, reasoning: "", content: "", toolCalls: [] };
    }
    return this.currentStep;
  }

  private closeStep(endedAt: number, interrupted: boolean): void {
    if (!this.currentStep) {
      return;
    }
    const step = this.currentStep;
    this.currentStep = undefined;
    if (!step.reasoning && !step.content && step.toolCalls.length === 0) {
      return;
    }
    const toolCalls: SessionToolCallRecord[] = step.toolCalls.map((tool) => ({
      id: tool.id,
      name: tool.name,
      arguments: tool.arguments,
      status: tool.status ?? "error",
      result:
        tool.result ?? JSON.stringify({ error: interrupted ? "已中止" : "工具未返回结果" }),
      ...(tool.images && tool.images.length > 0 ? { images: tool.images } : {}),
      ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
      endedAt: tool.endedAt ?? endedAt,
    }));
    const record: SessionStepRecord = {
      type: "step",
      turnId: this.turnId,
      index: step.index,
      startedAt: step.startedAt,
      endedAt,
      ...(step.reasoning ? { reasoning: step.reasoning } : {}),
      ...(step.content ? { content: step.content } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(step.usage ? { usage: step.usage } : {}),
      ...(step.generationMs !== undefined ? { generationMs: step.generationMs } : {}),
      ...(interrupted ? { interrupted: true } : {}),
    };
    const { sessionStore, sessionId } = this.options;
    this.enqueuePersist(() => sessionStore.appendStep(sessionId, record));
  }

  private persistTurnEnd(
    ts: number,
    finishReason: "completed" | "aborted" | "error",
    error: string | undefined,
    meta: TurnMeta | undefined,
  ): void {
    if (!this.turnId || this.ended) {
      return;
    }
    this.ended = true;
    const record: SessionTurnEndRecord = {
      type: "turn_end",
      turnId: this.turnId,
      ts,
      finishReason,
      ...(error ? { error } : {}),
      ...(meta ? { meta } : {}),
    };
    const { sessionStore, sessionId } = this.options;
    this.enqueuePersist(() => sessionStore.appendTurnEnd(sessionId, record));
  }

  private enqueuePersist(task: () => Promise<void>): void {
    this.persistTasks.push(task().catch((error) => this.reportPersistError(error)));
  }
}
