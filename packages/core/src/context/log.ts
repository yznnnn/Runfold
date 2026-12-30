import type { ContextStats } from "./manager.ts";

/** 是否需要在日志中输出上下文摘要：发生裁剪或完成全部治理后仍超预算 */
export function shouldLogContext(stats: ContextStats): boolean {
  return stats.droppedMessages > 0 || stats.prunedToolResults > 0 || stats.overBudget;
}

/** 上下文摘要日志（[context] 前缀），用于观察每步请求的裁剪情况 */
export function formatContextLog(stats: ContextStats, step: number): string {
  return (
    `[context] step=${step} tokens=${stats.estimatedTokens}/${stats.inputBudgetTokens} ` +
    `messages=${stats.requestMessages}/${stats.totalMessages} ` +
    `droppedTurns=${stats.droppedTurns} droppedMessages=${stats.droppedMessages} ` +
    `prunedTools=${stats.prunedToolResults} omittedImages=${stats.omittedImages} ` +
    `calibration=${stats.calibration.toFixed(2)}` +
    (stats.overBudget ? " overBudget=true" : "")
  );
}
