import type {
  AgentEvent,
  SessionStepRecord,
  SessionTurnEndRecord,
  Step,
  TurnMeta,
} from "@runfold/agent-core";
import type { SessionStore } from "@runfold/storage";

const MAX_UI_TOOL_RESULT = 12000;

export interface TurnRecorderOptions {
  sessionId: string;
  startedAt: number;
  sessionStore: Pick<SessionStore, "appendStep" | "appendTurnEnd">;
  log(message: string): void;
  /** 转发给调用方的 Agent 事件；超长工具结果会按界面长度上限截断，落盘内容保持完整 */
  emitAgentEvent(event: AgentEvent): void;
  notify(level: "info" | "error", message: string): void;
}

/**
 * 单轮运行的事件记录器：
 * - step 的内容、时间戳与中断标记由内核 Step 定稿，记录器只负责把关闭的 step 快照落盘（recordStep）；
 * - 把 AgentEvent 转发给界面（超长工具结果按界面长度上限截断）；
 * - 负责 turn_end 落盘与终止事件延后释放，避免界面在落盘完成前解除忙碌。
 */
export class TurnRecorder {
  private turnId = "";
  private modelLabel = "";
  private ended = false;
  /** 终止事件在运行层完成落盘并解除忙碌后再转发，避免前端先解除忙碌导致提交被拒 */
  private terminalEvent: AgentEvent | undefined;
  private readonly persistTasks: Promise<void>[] = [];
  private persistenceWarned = false;

  constructor(private readonly options: TurnRecorderOptions) {}

  begin(turnId: string, modelLabel: string): void {
    this.turnId = turnId;
    this.modelLabel = modelLabel;
  }

  /** 持久化一个已关闭的 step 快照；没有任何内容的空 step 不落盘 */
  recordStep(step: Step): void {
    const snapshot = step.snapshot();
    if (!snapshot) {
      return;
    }
    const record: SessionStepRecord = {
      type: "step",
      turnId: this.turnId,
      index: snapshot.index,
      startedAt: snapshot.startedAt,
      endedAt: snapshot.endedAt,
      ...(snapshot.reasoning ? { reasoning: snapshot.reasoning } : {}),
      ...(snapshot.content ? { content: snapshot.content } : {}),
      ...(snapshot.toolCalls.length > 0 ? { toolCalls: snapshot.toolCalls } : {}),
      ...(snapshot.usage ? { usage: snapshot.usage } : {}),
      ...(snapshot.generationMs !== undefined ? { generationMs: snapshot.generationMs } : {}),
      ...(snapshot.interrupted ? { interrupted: true } : {}),
    };
    this.persistStep(record);
  }

  reportPersistError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.options.log(`[storage] 写入会话失败：${message}`);
    if (!this.persistenceWarned) {
      this.persistenceWarned = true;
      this.options.notify(
        "error",
        `持久化写入失败：${message}。本次对话仍可继续，但重启后可能丢失记录。`,
      );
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

  /** 运行流程自身抛错时补发错误事件并收尾本轮 */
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
      case "done": {
        this.persistTurnEnd(persistedMeta?.timestamp ?? now, event.finishReason, undefined, persistedMeta);
        break;
      }
      case "aborted": {
        this.persistTurnEnd(persistedMeta?.timestamp ?? now, "aborted", undefined, persistedMeta);
        break;
      }
      case "error": {
        this.persistTurnEnd(
          persistedMeta?.timestamp ?? now,
          "error",
          event.message,
          persistedMeta,
        );
        break;
      }
      default:
        break;
    }

    if (outputEvent.type === "done" || outputEvent.type === "aborted" || outputEvent.type === "error") {
      this.terminalEvent = outputEvent;
      return;
    }
    this.postEvent(outputEvent);
  }

  private postEvent(outputEvent: AgentEvent): void {
    if (outputEvent.type === "tool_result" && outputEvent.content.length > MAX_UI_TOOL_RESULT) {
      this.options.emitAgentEvent({
        ...outputEvent,
        content: `${outputEvent.content.slice(0, MAX_UI_TOOL_RESULT)}\n…(结果已截断)`,
      });
      return;
    }
    this.options.emitAgentEvent(outputEvent);
  }

  private persistStep(record: SessionStepRecord): void {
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
