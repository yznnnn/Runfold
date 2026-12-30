import type { ToolCall } from "@runfold/llm/contract";

/** 连续出现相同工具调用且返回完全相同结果达到该次数时判定为死循环，停止本轮 */
export const MAX_REPEATED_TOOL_CALLS = 3;

/**
 * 重复调用保护：连续出现相同工具调用（名称 + 参数）且返回完全相同结果达到阈值时判定为死循环。
 * 属于回合级循环守卫：由 Turn 在每次工具调用产出结果后记录，并在一个 step 的工具全部执行完后检查。
 */
export class RepeatGuard {
  private signature = "";
  private result = "";
  private toolName = "";
  private count = 0;

  constructor(private readonly threshold: number = MAX_REPEATED_TOOL_CALLS) {}

  record(call: ToolCall, content: string): void {
    const signature = `${call.name}:${JSON.stringify(call.arguments ?? {})}`;
    if (signature === this.signature && content === this.result) {
      this.count += 1;
      return;
    }
    this.signature = signature;
    this.result = content;
    this.toolName = call.name;
    this.count = 1;
  }

  /** 连续相同调用（参数与结果都相同）是否已达到熔断阈值 */
  get tripped(): boolean {
    return this.count >= this.threshold;
  }

  /** 熔断时展示给用户的说明 */
  describeLoop(): string {
    return (
      `检测到模型连续 ${this.count} 次以相同参数调用工具 ${this.toolName} 且返回相同结果，` +
      "已停止本轮以避免死循环。"
    );
  }
}
