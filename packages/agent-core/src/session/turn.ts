import { formatContextLog, shouldLogContext } from "../context/log.ts";
import type { ModelClient } from "../llm/types.ts";
import { abortError, RepeatGuard, ToolExecutor } from "../tool-executor.ts";
import type { AgentEvent, AgentHost } from "../types.ts";
import type { Session } from "./session.ts";
import { Step } from "./step.ts";
import type { UserInput } from "./user-input.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** 一次运行的注入参数：宿主、模型、中止信号与事件出口都由调用方按回合提供 */
export interface TurnRunParams {
  host: AgentHost;
  model: ModelClient;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

/**
 * 一个回合：从写入用户输入开始，循环「投影上下文 → 请求模型 → 执行工具」直到
 * 模型给出无工具调用的最终回复，或被中止、出错、触发重复调用保护。
 *
 * 会话历史只在 step 边界写入；中止或异常时把历史回滚到当前 step 起点，
 * 与记录器「未完成 step 标记 interrupted 并在重放时跳过」的语义保持一致。
 */
export class Turn {
  readonly id: string;
  readonly input: UserInput;
  private readonly session: Session;
  private readonly stepList: Step[] = [];
  private readonly toolExecutor: ToolExecutor;
  private readonly repeatGuard = new RepeatGuard();
  /** 当前 step 在会话历史中的起始位置；小于 0 表示没有可回滚的 step */
  private checkpoint = -1;

  constructor(session: Session, id: string, input: UserInput) {
    this.session = session;
    this.id = id;
    this.input = input;
    this.toolExecutor = new ToolExecutor(session.toolRegistry);
  }

  /** 已提交的步骤（被回滚的 step 会被移除） */
  get steps(): readonly Step[] {
    return this.stepList;
  }

  async run(params: TurnRunParams): Promise<void> {
    const { host, model, signal, onEvent } = params;
    this.session.appendMessages(this.input.toMessage());

    try {
      for (let index = 0; ; index += 1) {
        this.throwIfAborted(signal);

        onEvent({ type: "assistant_start", step: index });
        const step = new Step(index, this.session.historyLength);
        this.stepList.push(step);
        this.checkpoint = step.historyStart;

        const specs = this.session.toolSpecs();
        const request = this.session.buildRequest(specs);
        if (shouldLogContext(request.stats)) {
          host.log?.(formatContextLog(request.stats, index));
        }

        const response = await model.complete(request.messages, specs, {
          signal,
          onReasoningDelta: (delta) => {
            step.appendReasoning(delta);
            onEvent({ type: "reasoning_delta", delta });
          },
          onTextDelta: (delta) => {
            step.appendText(delta);
            onEvent({ type: "text_delta", delta });
          },
        });

        if (response.usage) {
          this.session.recordUsage(response.usage.promptTokens, request.stats.rawEstimatedTokens);
          step.setUsage(response.usage);
          onEvent({ type: "step_usage", usage: response.usage });
        }

        this.throwIfAborted(signal);

        this.session.appendMessages(step.complete(response));

        if (step.toolCalls.length === 0) {
          onEvent({ type: "done", finishReason: "completed" });
          return;
        }

        for (const call of step.toolCalls) {
          const { result } = await this.toolExecutor.execute(call, {
            host,
            signal,
            messages: this.session.messages,
            emit: onEvent,
          });
          this.session.appendMessages(step.recordToolResult(call, result));
          this.repeatGuard.record(call, result.content);
        }

        const toolImageMessage = step.toolImageMessage();
        if (toolImageMessage) {
          this.session.appendMessages(toolImageMessage);
        }

        if (this.repeatGuard.tripped) {
          this.rollback();
          onEvent({ type: "error", message: this.repeatGuard.describeLoop() });
          return;
        }
      }
    } catch (error) {
      this.rollback();
      if (isAbortError(error) || signal?.aborted) {
        onEvent({ type: "aborted" });
        return;
      }
      onEvent({ type: "error", message: errorMessage(error) });
    }
  }

  /** 中止检查统一以 AbortError 抛出，由 run 的 catch 收口为回滚 + aborted */
  private throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw abortError();
    }
  }

  /** 回滚当前 step：会话历史截断到该 step 起点，并撤销对应的 Step 记录 */
  private rollback(): void {
    if (this.checkpoint < 0) {
      return;
    }
    const target = this.checkpoint;
    this.checkpoint = -1;
    this.session.truncateMessages(target);
    while (
      this.stepList.length > 0 &&
      this.stepList[this.stepList.length - 1]!.historyStart >= target
    ) {
      this.stepList.pop();
    }
  }
}
