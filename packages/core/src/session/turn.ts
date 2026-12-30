import { formatContextLog, shouldLogContext } from "../context/log.ts";
import type { ModelClient } from "@runfold/llm/contract";
import type { AgentEvent } from "../shared/events.ts";
import { errorMessage, isAbortError, throwIfAborted } from "../shared/errors.ts";
import type { InteractionPort, WorkspaceToolEnv } from "../shared/host.ts";
import type { PermissionGate } from "../shared/permission.ts";
import { RepeatGuard } from "./loop-guard.ts";
import type { Session } from "./session.ts";
import { Step } from "./step.ts";
import type { UserInput } from "./input.ts";

/** 一次运行的注入参数：模型、工具窄端口、中止信号与事件出口都由调用方按回合提供 */
export interface TurnRunParams {
  model: ModelClient;
  /** 权限判定与审批端口 */
  permissionGate: PermissionGate;
  /** 用户交互端口 */
  interaction: InteractionPort;
  /** 工作区与命令执行环境 */
  toolEnv: WorkspaceToolEnv;
  /** 日志出口（上下文裁剪摘要），与工具执行环境解耦 */
  log?: (message: string) => void;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  /**
   * step 关闭时回调：Turn 已把该 step 的消息、时间戳与中断标记定稿，供持久化或统计使用。
   * 被中止或回滚的 step 同样会回调（其 interrupted 标记为 true）。
   */
  onStepClosed?: (step: Step) => void;
}

/**
 * 一个回合：从写入用户输入开始，循环「投影上下文 → 请求模型 → 执行工具」直到
 * 模型给出无工具调用的最终回复，或被中止、出错、触发重复调用保护。
 *
 * 每个 Step 是原子的：执行完成后才把消息一次性提交到会话历史；
 * 中止、异常或循环熔断时整步丢弃，与记录器「未完成 step 标记 interrupted 并在重放时跳过」的语义保持一致。
 */
export class Turn {
  readonly id: string;
  readonly input: UserInput;
  private readonly session: Session;
  private readonly stepList: Step[] = [];
  private readonly repeatGuard = new RepeatGuard();
  /** 当前尚未关闭的 step：成功提交或异常收尾时关闭并通知观察者 */
  private currentStep: Step | undefined;
  private notifyStepClosed: ((step: Step) => void) | undefined;

  constructor(session: Session, id: string, input: UserInput) {
    this.session = session;
    this.id = id;
    this.input = input;
  }

  /** 已提交的步骤（未完成或被丢弃的 step 不会进入该列表） */
  get steps(): readonly Step[] {
    return this.stepList;
  }

  async run(params: TurnRunParams): Promise<void> {
    const { model, signal, onEvent } = params;
    this.notifyStepClosed = params.onStepClosed;
    this.session.appendMessages(this.input.toMessage());

    try {
      for (let index = 0; ; index += 1) {
        throwIfAborted(signal);

        onEvent({ type: "assistant_start", step: index });
        const tools = this.session.toolSnapshot();
        const request = this.session.buildRequest(tools.specs);
        if (shouldLogContext(request.stats)) {
          params.log?.(formatContextLog(request.stats, index));
        }

        const step = new Step(index, this.session.historyLength);
        this.currentStep = step;
        const result = await step.run({
          model,
          request,
          tools,
          permissionGate: params.permissionGate,
          interaction: params.interaction,
          toolEnv: params.toolEnv,
          history: this.session.messages,
          ...(signal ? { signal } : {}),
          onEvent,
          onUsage: (usage, rawEstimatedTokens) =>
            this.session.recordUsage(usage.promptTokens, rawEstimatedTokens),
          onToolResult: (call, toolResult) => this.repeatGuard.record(call, toolResult.content),
        });

        if (result.outcome === "aborted") {
          this.closeStep(true);
          onEvent({ type: "aborted" });
          return;
        }
        if (result.outcome === "failed") {
          this.closeStep(true);
          onEvent({ type: "error", message: result.error ?? "未知错误" });
          return;
        }
        if (result.outcome === "tool_calls" && this.repeatGuard.tripped) {
          this.closeStep(true);
          onEvent({ type: "error", message: this.repeatGuard.describeLoop() });
          return;
        }
        // 工具执行期间被中止：本步尚未进入下一轮，整步丢弃并按 aborted 收尾
        if (result.outcome === "tool_calls" && signal?.aborted) {
          this.closeStep(true);
          onEvent({ type: "aborted" });
          return;
        }

        // 原子提交：只有成功完成的 step 才写入会话历史
        this.session.appendMessages(...result.messages);
        this.stepList.push(step);
        this.closeStep(false);
        if (result.outcome === "completed") {
          onEvent({ type: "done", finishReason: "completed" });
          return;
        }
      }
    } catch (error) {
      const aborted = isAbortError(error) || Boolean(signal?.aborted);
      this.closeStep(true);
      if (aborted) {
        onEvent({ type: "aborted" });
        return;
      }
      onEvent({ type: "error", message: errorMessage(error) });
    }
  }

  /** 关闭当前未关闭的 step，并通知观察者（空 step 也通知，由观察者决定是否落盘） */
  private closeStep(interrupted: boolean): void {
    const step = this.currentStep;
    if (!step) {
      return;
    }
    this.currentStep = undefined;
    step.close(interrupted);
    this.notifyStepClosed?.(step);
  }
}
