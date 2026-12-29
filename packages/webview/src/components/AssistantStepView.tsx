import { useEffect, useRef, useState } from "react";
import { Brain } from "lucide-react";
import { MarkdownView } from "../MarkdownView";
import { formatDuration } from "../format";
import type { UiAssistantStep } from "../state";
import { VisualStreamingContext } from "../visual/VisualBlock";
import { FoldChevron } from "./FoldChevron";
import { ToolCard } from "./ToolCard";

export function AssistantStepView({
  step,
  index,
  showHeader,
  isActiveStep,
}: {
  step: UiAssistantStep;
  index: number;
  showHeader: boolean;
  isActiveStep: boolean;
}) {
  // 执行中的步骤保持展开，执行结束（变为历史步骤）后自动收缩
  const [open, setOpen] = useState(isActiveStep);
  const wasActiveRef = useRef(isActiveStep);
  useEffect(() => {
    if (wasActiveRef.current && !isActiveStep) {
      setOpen(false);
    }
    wasActiveRef.current = isActiveStep;
  }, [isActiveStep]);
  const reasoningActive =
    isActiveStep && step.content.length === 0 && step.toolCalls.length === 0;
  // 思考内容有独立的最大高度滚动区，输出中需要自身跟随到底部；用户主动上翻时暂停跟随
  const reasoningRef = useRef<HTMLDivElement | null>(null);
  const followReasoningRef = useRef(true);
  useEffect(() => {
    if (!reasoningActive) {
      followReasoningRef.current = true;
      return;
    }
    const element = reasoningRef.current;
    if (!element || !followReasoningRef.current) {
      return;
    }
    element.scrollTop = element.scrollHeight;
  }, [step.reasoning, reasoningActive]);
  const stepDurationMs =
    step.startedAt !== undefined && step.endedAt !== undefined
      ? Math.max(0, step.endedAt - step.startedAt)
      : undefined;

  const body = (
    <>
      {step.reasoning && (
        <details className="fold-block" open={reasoningActive}>
          <summary className="fold-summary">
            <FoldChevron />
            <Brain className="fold-icon" size={12} strokeWidth={1.75} aria-hidden="true" />
            <span className="fold-title">思考</span>
          </summary>
          <div
            className="fold-body reasoning-content"
            ref={reasoningRef}
            onScroll={(event) => {
              const element = event.currentTarget;
              followReasoningRef.current =
                element.scrollHeight - element.scrollTop - element.clientHeight <= 24;
            }}
          >
            {step.reasoning}
          </div>
        </details>
      )}
      {step.content.length > 0 && (
        <div className="assistant-bubble">
          <VisualStreamingContext.Provider value={isActiveStep}>
            <MarkdownView content={step.content} />
          </VisualStreamingContext.Provider>
          {isActiveStep && <span className="cursor" />}
        </div>
      )}
      {step.toolCalls.length > 0 && (
        <div className="tool-list">
          {step.toolCalls.map((tool) => (
            <ToolCard key={tool.callId} tool={tool} />
          ))}
        </div>
      )}
      {isActiveStep &&
        step.content.length === 0 &&
        step.toolCalls.length === 0 &&
        !step.reasoning && <div className="thinking">思考中...</div>}
    </>
  );

  if (!showHeader) {
    return <div className="assistant-step">{body}</div>;
  }

  return (
    <details className="assistant-step step-block" open={open}>
      <summary
        className="step-summary"
        onClick={(event) => {
          event.preventDefault();
          setOpen((value) => !value);
        }}
      >
        <FoldChevron />
        <span className="step-divider-label">
          步骤 {index + 1}
          {stepDurationMs !== undefined && ` · ${formatDuration(stepDurationMs)}`}
          {step.toolCalls.length > 0 && ` · 工具调用 ${step.toolCalls.length} 次`}
        </span>
      </summary>
      <div className="step-body">{body}</div>
    </details>
  );
}
