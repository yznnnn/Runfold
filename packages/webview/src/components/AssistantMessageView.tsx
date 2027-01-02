import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatDuration, formatTimestamp, formatTokenCount } from "../format";
import {
  accumulateUsageBreakdown,
  emptyUsageBreakdown,
  formatUsageBreakdown,
} from "../usage";
import type { UiAssistantMessage } from "../state";
import { AssistantStepView } from "./AssistantStepView";
import { FoldChevron } from "./FoldChevron";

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
  const [metaTipPos, setMetaTipPos] = useState<{ left: number; top: number } | null>(null);
  const metaRef = useRef<HTMLDivElement | null>(null);
  const metaTipRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!metaTipPos || !metaTipRef.current) {
      return;
    }
    const rect = metaTipRef.current.getBoundingClientRect();
    const overflowRight = rect.right - (window.innerWidth - 12);
    if (overflowRight > 0) {
      setMetaTipPos((pos) =>
        pos ? { ...pos, left: Math.max(12, pos.left - overflowRight) } : pos,
      );
    }
  }, [metaTipPos]);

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

  const meta = message.meta;
  const showMeta = Boolean(meta || turnUsageLines);
  const metaTooltipLines: string[] = [];
  if (meta) {
    if (meta.model) {
      metaTooltipLines.push(`模型：${meta.model}`);
    }
    metaTooltipLines.push(`耗时：${formatDuration(meta.elapsedMs)}`);
  }
  if (turnUsageLines) {
    metaTooltipLines.push(
      turnUsageLines.total,
      `${turnUsageLines.input}（${turnUsageLines.inputTip}）`,
      `${turnUsageLines.output}（${turnUsageLines.outputTip}）`,
    );
  }

  const showMetaTooltip = () => {
    const rect = metaRef.current?.getBoundingClientRect();
    if (rect) {
      setMetaTipPos({ left: rect.left, top: rect.top - 6 });
    }
  };

  const sep = <span className="message-meta-sep" aria-hidden="true">·</span>;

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
      {showMeta && (
        <div
          ref={metaRef}
          className="message-meta"
          onMouseEnter={showMetaTooltip}
          onMouseLeave={() => setMetaTipPos(null)}
        >
          <div className="message-meta-group">
            {meta?.model && (
              <span className="message-meta-model">{meta.model}</span>
            )}
            {turnUsageLines && (
              <>
                {meta?.model && sep}
                <span className="message-meta-item">{formatTokenCount(turnBreakdown.total)} tokens</span>
              </>
            )}
          </div>
          {meta && (
            <div className="message-meta-group message-meta-group-end">
              <span className="message-meta-item">耗时 {formatDuration(meta.elapsedMs)}</span>
              {meta.timestamp !== undefined && (
                <>
                  {sep}
                  <span className="message-meta-time">{formatTimestamp(meta.timestamp)}</span>
                </>
              )}
            </div>
          )}
          {metaTipPos &&
            createPortal(
              <div
                ref={metaTipRef}
                className="message-meta-tooltip"
                style={{ left: metaTipPos.left, top: metaTipPos.top }}
                role="tooltip"
              >
                {metaTooltipLines.join("\n")}
              </div>,
              document.body,
            )}
        </div>
      )}
    </div>
  );
}
