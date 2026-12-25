import { createContext, useContext, useState } from "react";
import { MessageCircleQuestionMark } from "lucide-react";
import type {
  UserQuestion,
  UserQuestionOption,
  UserQuestionResponse,
} from "@native-agent/agent-core/types";
import { formatDuration, truncateText } from "../format";
import type { UiToolCall } from "../state";
import { TOOL_STATUS_TEXT, toolDurationMs, toolErrorSummary } from "../tools";
import { FoldChevron } from "./FoldChevron";

interface AskUserContextValue {
  busy: boolean;
  answer: (requestId: string, response: UserQuestionResponse) => void;
}

export const AskUserContext = createContext<AskUserContextValue | null>(null);

export function parseAskUserQuestions(argsText: string): UserQuestion[] | null {
  try {
    const parsed = JSON.parse(argsText) as { questions?: unknown };
    if (!Array.isArray(parsed.questions)) {
      return null;
    }
    const questions: UserQuestion[] = [];
    for (const item of parsed.questions) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const record = item as Record<string, unknown>;
      const question = typeof record.question === "string" ? record.question : "";
      const rawOptions = Array.isArray(record.options) ? record.options : [];
      const options: UserQuestionOption[] = [];
      for (const option of rawOptions) {
        if (!option || typeof option !== "object") {
          continue;
        }
        const opt = option as Record<string, unknown>;
        if (typeof opt.label !== "string" || !opt.label) {
          continue;
        }
        options.push({
          label: opt.label,
          ...(typeof opt.description === "string" && opt.description
            ? { description: opt.description }
            : {}),
        });
      }
      if (!question || options.length === 0) {
        continue;
      }
      questions.push({
        id: `q${questions.length + 1}`,
        ...(typeof record.header === "string" && record.header ? { header: record.header } : {}),
        question,
        options,
        ...(record.multiSelect === true ? { multiSelect: true } : {}),
        ...(record.allowCustom === false ? { allowCustom: false } : {}),
      });
    }
    return questions.length > 0 ? questions : null;
  } catch {
    return null;
  }
}

interface AskUserResultView {
  status: "answered" | "declined" | "cancelled";
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
}

function parseAskUserResult(result: string | undefined): AskUserResultView | null {
  if (!result) {
    return null;
  }
  try {
    const parsed = JSON.parse(result) as Record<string, unknown>;
    const status = parsed.status;
    if (status !== "answered" && status !== "declined" && status !== "cancelled") {
      return null;
    }
    const answers: AskUserResultView["answers"] = [];
    if (Array.isArray(parsed.answers)) {
      for (const item of parsed.answers) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const answer = item as Record<string, unknown>;
        if (typeof answer.id !== "string") {
          continue;
        }
        answers.push({
          id: answer.id,
          selected: Array.isArray(answer.selected)
            ? answer.selected.filter((value): value is string => typeof value === "string")
            : [],
          ...(typeof answer.custom === "string" && answer.custom ? { custom: answer.custom } : {}),
        });
      }
    }
    return { status, answers };
  } catch {
    return null;
  }
}

export function AskUserToolCard({ tool, questions }: { tool: UiToolCall; questions: UserQuestion[] }) {
  const context = useContext(AskUserContext);
  const [submitted, setSubmitted] = useState(false);
  const [answers, setAnswers] = useState<Record<string, { selected: string[]; custom: string }>>({});
  const resultView = parseAskUserResult(tool.result);
  const interactive = tool.status === "running" && !submitted && Boolean(context?.busy);
  const durationMs = toolDurationMs(tool);
  const errorSummary = toolErrorSummary(tool);
  const allAnswered = questions.every((question) => {
    const answer = answers[question.id];
    return Boolean(answer && (answer.selected.length > 0 || answer.custom.trim().length > 0));
  });

  const updateAnswer = (
    questionId: string,
    updater: (current: { selected: string[]; custom: string }) => {
      selected: string[];
      custom: string;
    },
  ) => {
    setAnswers((current) => ({
      ...current,
      [questionId]: updater(current[questionId] ?? { selected: [], custom: "" }),
    }));
  };

  const submit = () => {
    if (!context || !allAnswered || submitted) {
      return;
    }
    setSubmitted(true);
    context.answer(tool.callId, {
      status: "answered",
      answers: questions.map((question) => {
        const answer = answers[question.id] ?? { selected: [], custom: "" };
        const custom = answer.custom.trim();
        return {
          id: question.id,
          selected: answer.selected,
          ...(custom ? { custom } : {}),
        };
      }),
    });
  };

  const skip = () => {
    if (!context || submitted) {
      return;
    }
    setSubmitted(true);
    context.answer(tool.callId, { status: "declined" });
  };

  const statusText = interactive
    ? "等待回答..."
    : resultView?.status === "answered"
      ? "已回答"
      : resultView?.status === "declined"
        ? "已跳过"
        : resultView?.status === "cancelled"
          ? "已取消"
          : submitted && !resultView
            ? "已提交"
            : tool.status === "running"
              ? "未回答"
              : TOOL_STATUS_TEXT[tool.status];
  const statusClass =
    resultView || submitted ? (tool.status === "error" ? "error" : "done") : tool.status;

  return (
    <details className="fold-block tool-fold" open={interactive || tool.status === "error"}>
      <summary className="fold-summary">
        <FoldChevron />
        <MessageCircleQuestionMark
          className="fold-icon"
          size={12}
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span className="fold-title">询问用户</span>
        <span className="fold-meta">
          {durationMs !== undefined && (
            <span className="fold-duration">{formatDuration(durationMs)}</span>
          )}
          <span
            className={`fold-status status-${statusClass}`}
            title={errorSummary ?? undefined}
          >
            {statusText}
            {errorSummary ? ` · ${errorSummary}` : ""}
          </span>
        </span>
      </summary>
      <div className="fold-body tool-fold-body">
        {interactive ? (
          <div className="ask-user-form">
            {questions.map((question, questionIndex) => {
              const answer = answers[question.id] ?? { selected: [], custom: "" };
              const multi = question.multiSelect === true;
              return (
                <div className="ask-user-question" key={question.id}>
                  <div className="ask-user-question-head">
                    <span className="ask-user-question-index">{questionIndex + 1}.</span>
                    {question.header && <span className="ask-user-chip">{question.header}</span>}
                    <span className="ask-user-question-text">{question.question}</span>
                    {multi && <span className="ask-user-hint">可多选</span>}
                  </div>
                  <div className="ask-user-options">
                    {question.options.map((option) => {
                      const checked = answer.selected.includes(option.label);
                      return (
                        <button
                          type="button"
                          className={`ask-user-option${checked ? " selected" : ""}`}
                          key={option.label}
                          onClick={() => {
                            if (multi) {
                              updateAnswer(question.id, (current) => ({
                                ...current,
                                selected: current.selected.includes(option.label)
                                  ? current.selected.filter((label) => label !== option.label)
                                  : [...current.selected, option.label],
                              }));
                            } else {
                              updateAnswer(question.id, () => ({
                                selected: [option.label],
                                custom: "",
                              }));
                            }
                          }}
                        >
                          <span className="ask-user-marker">{checked ? "[x]" : "[ ]"}</span>
                          <span className="ask-user-option-body">
                            <span className="ask-user-option-label">{option.label}</span>
                            {option.description && (
                              <span className="ask-user-option-desc">{option.description}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                    {question.allowCustom !== false && (
                      <label
                        className={`ask-user-option ask-user-custom-row${answer.custom.trim() ? " selected" : ""}`}
                      >
                        <span className="ask-user-marker">
                          {answer.custom.trim() ? "[x]" : "[ ]"}
                        </span>
                        <input
                          className="ask-user-custom"
                          type="text"
                          value={answer.custom}
                          placeholder={multi ? "其他（可附加）" : "其他"}
                          onChange={(event) => {
                            const value = event.target.value;
                            updateAnswer(question.id, (current) => ({
                              ...current,
                              selected: multi ? current.selected : [],
                              custom: value,
                            }));
                          }}
                        />
                      </label>
                    )}
                  </div>
                </div>
              );
            })}
            <div className="ask-user-actions">
              <button
                className="btn primary"
                onClick={submit}
                disabled={!allAnswered}
                title={allAnswered ? undefined : "请先回答所有问题，或点击跳过"}
              >
                提交回答
              </button>
              <button className="btn secondary" onClick={skip}>
                跳过
              </button>
            </div>
          </div>
        ) : resultView || submitted || tool.status === "running" ? (
          <div className="ask-user-form read-only">
            {questions.map((question, questionIndex) => {
              const answer = resultView?.answers.find((item) => item.id === question.id);
              const selected = answer?.selected ?? [];
              const custom = answer?.custom ?? "";
              const multi = question.multiSelect === true;
              return (
                <div className="ask-user-question" key={question.id}>
                  <div className="ask-user-question-head">
                    <span className="ask-user-question-index">{questionIndex + 1}.</span>
                    {question.header && <span className="ask-user-chip">{question.header}</span>}
                    <span className="ask-user-question-text">{question.question}</span>
                    {multi && <span className="ask-user-hint">可多选</span>}
                  </div>
                  <div className="ask-user-options">
                    {question.options.map((option) => {
                      const checked = selected.includes(option.label);
                      return (
                        <div
                          className={`ask-user-option read-only${checked ? " selected" : ""}`}
                          key={option.label}
                        >
                          <span className="ask-user-marker">{checked ? "[x]" : "[ ]"}</span>
                          <span className="ask-user-option-body">
                            <span className="ask-user-option-label">{option.label}</span>
                            {option.description && (
                              <span className="ask-user-option-desc">{option.description}</span>
                            )}
                          </span>
                        </div>
                      );
                    })}
                    {question.allowCustom !== false && (
                      <div
                        className={`ask-user-option read-only${custom.trim() ? " selected" : ""}`}
                      >
                        <span className="ask-user-marker">
                          {custom.trim() ? "[x]" : "[ ]"}
                        </span>
                        <span className="ask-user-option-label">
                          {custom ? `其他：${custom}` : "其他"}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
            {resultView?.status === "declined" ? (
              <div className="ask-user-result-note">用户跳过了本次提问</div>
            ) : resultView?.status === "cancelled" ? (
              <div className="ask-user-result-note">提问已取消</div>
            ) : submitted && !resultView ? (
              <div className="ask-user-result-note">正在提交回答…</div>
            ) : tool.status === "running" ? (
              <div className="ask-user-result-note">提问未完成（本轮已中止）</div>
            ) : null}
          </div>
        ) : tool.result ? (
          <>
            <div className="tool-section-label">结果</div>
            <pre>{truncateText(tool.result, 2000)}</pre>
          </>
        ) : null}
      </div>
    </details>
  );
}
