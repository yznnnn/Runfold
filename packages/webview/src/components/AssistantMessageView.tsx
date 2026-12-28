import { useEffect, useRef, useState } from "react";
import { formatDuration, formatTimestamp } from "../format";
import {
  accumulateUsageBreakdown,
  emptyUsageBreakdown,
  formatUsageBreakdown,
} from "../usage";
import type { UiAssistantMessage } from "../state";
import { AssistantStepView } from "./AssistantStepView";
import { FoldChevron } from "./FoldChevron";
import { UsageTip } from "./UsageTip";

export function AssistantMessageView({ message }: { message: UiAssistantMessage }) {
  // 流式输出时展开执行过程，输出完毕后默认收缩
  const [traceOpen, setTraceOpen] = useState(message.streaming);
  const wasStreamingRef = useRef(message.streaming);
  useEffect(() => {
    if (wasStreamingRef.current && !message.streaming) {
      setTraceOpen(false);
    }
    wasStreamingRef.current = message.streaming;
  }, [message.streaming]);
  const lastStepIndex = message.steps.length - 1;
  // 流式进行中最后一个 Step 仍在执行，按普通步骤留在执行过程内；
  // 本轮结束后最后一个 Step 才作为最终输出放在执行过程之外，不随「执行过程」一起折叠
  const finalStep =
    !message.streaming && lastStepIndex >= 0 ? message.steps[lastStepIndex] : undefined;
  const traceSteps = message.streaming ? message.steps : message.steps.slice(0, lastStepIndex);
  const traceToolCalls = traceSteps.reduce(
    (total, step) => total + step.toolCalls.length,
    0,
  );
  const turnBreakdown = emptyUsageBreakdown();
  const hasTurnUsage = accumulateUsageBreakdown(turnBreakdown, message.steps);
  const turnUsageLines = hasTurnUsage ? formatUsageBreakdown(turnBreakdown) : undefined;

  return (
    <div className="message assistant-message">
      {traceSteps.length > 0 && (
        <details className="trace-block" open={traceOpen}>
          <summary
            className="trace-summary"
            onClick={(event) => {
              event.preventDefault();
              setTraceOpen((value) => !value);
            }}
          >
            <FoldChevron />
            <span className="trace-label">
              执行过程 · {traceSteps.length} 个步骤
              {traceToolCalls > 0 && ` · 工具调用 ${traceToolCalls} 次`}
            </span>
          </summary>
          <div className="trace-body">
            {traceSteps.map((step, index) => (
              <AssistantStepView
                key={index}
                step={step}
                index={index}
                showHeader
                isActiveStep={message.streaming && index === traceSteps.length - 1}
              />
            ))}
          </div>
        </details>
      )}
      {finalStep && (
        <AssistantStepView
          step={finalStep}
          index={lastStepIndex}
          showHeader={false}
          isActiveStep={message.streaming}
        />
      )}
      {message.error && <div className="error-box">{message.error}</div>}
      {message.meta && (
        <div className="message-meta">
          {turnUsageLines && (
            <div className="message-meta-usage">
              <span>{turnUsageLines.total}</span>
              <UsageTip text={turnUsageLines.input} tip={turnUsageLines.inputTip} />
              <UsageTip text={turnUsageLines.output} tip={turnUsageLines.outputTip} />
            </div>
          )}
          <div className="message-meta-info">
            {message.meta.timestamp !== undefined && (
              <span className="message-meta-time">{formatTimestamp(message.meta.timestamp)}</span>
            )}
            <span>耗时 {formatDuration(message.meta.elapsedMs)}</span>
            <span className="message-meta-model">{message.meta.model}</span>
          </div>
        </div>
      )}
    </div>
  );
}
