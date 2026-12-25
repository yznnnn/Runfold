import { Fragment, createContext, useContext, useEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Brain,
  Check,
  ChevronDown,
  History,
  Info,
  MessageCircleQuestionMark,
  Pencil,
  ScrollText,
  Trash2,
  Wrench,
  X,
  ZoomIn,
} from "lucide-react";
import { estimateImageTokens } from "@native-agent/agent-core/image";
import {
  buildContentFromSegments,
  contextKey,
  splitContentWithContexts,
  type ComposerContentSegment,
} from "@native-agent/agent-core/chat-context";
import { DEFAULT_CONTEXT_WINDOW } from "@native-agent/agent-core/context";
import { FileRefChip, createFileRefElement } from "./FileRefChip";
import { MarkdownView } from "./MarkdownView";
import { vscode } from "./vscodeApi";
import {
  MAX_ATTACHMENTS,
  MAX_SOURCE_IMAGE_BYTES,
  normalizeImageFile,
  normalizeImageFromDataUrl,
} from "./image";
import type {
  AgentEvent,
  AgentProvider,
  ApprovalRequest,
  AvailableSkillInfo,
  CapabilitiesSnapshot,
  ChatContextItem,
  ExtensionToWebviewMessage,
  ImageAttachment,
  McpServerStatus,
  ProviderBalance,
  PublicConfig,
  SearchProviderId,
  SessionDetails,
  SkillContentResult,
  TokenUsage,
  TurnMeta,
  UserQuestion,
  UserQuestionOption,
  UserQuestionResponse,
} from "@native-agent/agent-core/types";
import type { SessionReplayEvent, SessionSummary } from "@native-agent/agent-core/session-log";

const CAMERA_START_TIMEOUT_MS = 15000;

function imageMetaTitle(image: ImageAttachment, index: number): string {
  const label = image.name ?? `图片 ${index + 1}`;
  if (image.width && image.height) {
    return `${label} · ${image.width}×${image.height} · 约 ${estimateImageTokens(image.width, image.height).toLocaleString("en-US")} tokens`;
  }
  return label;
}

interface UiToolCall {
  callId: string;
  name: string;
  argsText: string;
  status: "running" | "done" | "error";
  result?: string;
  images?: ImageAttachment[];
  startedAt?: number;
  endedAt?: number;
}

interface UiUserMessage {
  id: string;
  role: "user";
  content: string;
  images?: ImageAttachment[];
  contexts?: ChatContextItem[];
  timestamp?: number;
}

/** 一个 step 内的内容块：思考、正文、工具调用 */
interface UiAssistantStep {
  reasoning: string;
  content: string;
  toolCalls: UiToolCall[];
  usage?: TokenUsage;
  /** 模型请求耗时（毫秒，不含工具执行时间），用于计算输出 token 速度 */
  generationMs?: number;
  startedAt?: number;
  endedAt?: number;
}

/** 一个 turn 对应一条助手消息，内部聚合多个 step */
interface UiAssistantMessage {
  id: string;
  role: "assistant";
  steps: UiAssistantStep[];
  streaming: boolean;
  error?: string;
  meta?: TurnMeta;
}

function emptyStep(startedAt?: number): UiAssistantStep {
  return {
    reasoning: "",
    content: "",
    toolCalls: [],
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

type UiMessage = UiUserMessage | UiAssistantMessage;

interface UiState {
  seq: number;
  messages: UiMessage[];
  activeAssistantId: string | null;
  pendingApprovals: ApprovalRequest[];
  busy: boolean;
}

type Action =
  | {
      type: "local_submit";
      text: string;
      images?: ImageAttachment[];
      contexts?: ChatContextItem[];
      timestamp: number;
    }
  | { type: "local_reset" }
  | { type: "load_session"; events: SessionReplayEvent[] }
  | { type: "sync_busy"; busy: boolean }
  | { type: "agent_event"; event: AgentEvent }
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; approved: boolean };

const INITIAL_STATE: UiState = {
  seq: 0,
  messages: [],
  activeAssistantId: null,
  pendingApprovals: [],
  busy: false,
};

/** 从持久化会话日志重建界面状态 */
function buildUiStateFromEvents(events: SessionReplayEvent[]): UiState {
  let seq = 0;
  const messages: UiMessage[] = [];
  const assistants = new Map<string, UiAssistantMessage>();

  const ensureAssistant = (turnId: string): UiAssistantMessage => {
    let assistant = assistants.get(turnId);
    if (!assistant) {
      seq += 1;
      assistant = { id: `a-${seq}`, role: "assistant", steps: [], streaming: false };
      assistants.set(turnId, assistant);
      messages.push(assistant);
    }
    return assistant;
  };

  for (const event of events) {
    if (event.type === "user") {
      seq += 1;
      messages.push({
        id: `u-${seq}`,
        role: "user",
        content: event.content,
        timestamp: event.ts,
        ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
        ...(event.contexts && event.contexts.length > 0 ? { contexts: event.contexts } : {}),
      });
      continue;
    }
    if (event.type === "step") {
      const assistant = ensureAssistant(event.turnId);
      const generationMs =
        typeof event.generationMs === "number"
          ? event.generationMs
          : event.usage &&
              (event.toolCalls ?? []).length === 0 &&
              event.endedAt >= event.startedAt
            ? event.endedAt - event.startedAt
            : undefined;
      assistant.steps.push({
        reasoning: event.reasoning ?? "",
        content: event.content ?? "",
        toolCalls: (event.toolCalls ?? []).map((tool) => ({
          callId: tool.id,
          name: tool.name,
          argsText: JSON.stringify(tool.arguments ?? {}, null, 2),
          status: tool.status,
          result: tool.result,
          ...(tool.images && tool.images.length > 0 ? { images: tool.images } : {}),
          ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
          ...(tool.endedAt !== undefined ? { endedAt: tool.endedAt } : {}),
        })),
        ...(event.usage ? { usage: event.usage } : {}),
        ...(generationMs !== undefined && generationMs >= 0 ? { generationMs } : {}),
        startedAt: event.startedAt,
        endedAt: event.endedAt,
      });
      continue;
    }
    // turn_end
    const assistant =
      assistants.get(event.turnId) ??
      (event.finishReason === "error" || event.finishReason === "aborted"
        ? ensureAssistant(event.turnId)
        : undefined);
    if (!assistant) {
      continue;
    }
    if (event.finishReason === "aborted") {
      const hasOutput = assistant.steps.some(
        (step) => step.content.length > 0 || step.toolCalls.length > 0,
      );
      if (!hasOutput) {
        if (assistant.steps.length === 0) {
          assistant.steps.push(emptyStep(event.ts));
        }
        const last = assistant.steps[assistant.steps.length - 1]!;
        if (!last.content) {
          assistant.steps[assistant.steps.length - 1] = { ...last, content: "（已停止）" };
        }
      }
    }
    if (event.error) {
      assistant.error = event.error;
    }
    if (event.meta) {
      assistant.meta = event.meta;
    }
    assistant.streaming = false;
  }

  return { ...INITIAL_STATE, seq, messages };
}

function createAssistant(state: UiState, startedAt = Date.now()): { state: UiState; id: string } {
  const seq = state.seq + 1;
  const id = `a-${seq}`;
  const message: UiAssistantMessage = {
    id,
    role: "assistant",
    steps: [emptyStep(startedAt)],
    streaming: true,
  };
  return {
    state: {
      ...state,
      seq,
      messages: [...state.messages, message],
      activeAssistantId: id,
      busy: true,
    },
    id,
  };
}

function ensureActive(state: UiState): { state: UiState; id: string } {
  if (state.activeAssistantId) {
    return { state, id: state.activeAssistantId };
  }
  return createAssistant(state);
}

function updateAssistant(
  state: UiState,
  id: string,
  updater: (message: UiAssistantMessage) => UiAssistantMessage,
): UiState {
  return {
    ...state,
    messages: state.messages.map((message) =>
      message.id === id && message.role === "assistant" ? updater(message) : message,
    ),
  };
}

function updateLastStep(
  message: UiAssistantMessage,
  updater: (step: UiAssistantStep) => UiAssistantStep,
): UiAssistantMessage {
  const steps = message.steps.length > 0 ? message.steps : [emptyStep()];
  const last = steps[steps.length - 1]!;
  return { ...message, steps: [...steps.slice(0, -1), updater(last)] };
}

function closeLastStep(message: UiAssistantMessage, endedAt: number): UiAssistantMessage {
  if (message.steps.length === 0) {
    return message;
  }
  const last = message.steps[message.steps.length - 1]!;
  if (last.endedAt !== undefined) {
    return message;
  }
  return { ...message, steps: [...message.steps.slice(0, -1), { ...last, endedAt }] };
}

function applyAgentEvent(state: UiState, event: AgentEvent): UiState {
  switch (event.type) {
    case "assistant_start": {
      // 同一 turn 内的新 step 追加到当前助手消息，不新建消息
      const now = Date.now();
      if (!state.activeAssistantId) {
        return createAssistant(state, now).state;
      }
      return updateAssistant(state, state.activeAssistantId, (message) => {
        const closed = closeLastStep(message, now);
        return { ...closed, steps: [...closed.steps, emptyStep(now)], streaming: true };
      });
    }
    case "reasoning_delta": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) => ({
        ...updateLastStep(message, (step) => ({
          ...step,
          reasoning: step.reasoning + event.delta,
        })),
        streaming: true,
      }));
    }
    case "text_delta": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) => ({
        ...updateLastStep(message, (step) => ({
          ...step,
          content: step.content + event.delta,
        })),
        streaming: true,
      }));
    }
    case "step_usage": {
      const now = Date.now();
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) =>
        updateLastStep(message, (step) => ({
          ...step,
          usage: event.usage,
          ...(step.startedAt !== undefined
            ? { generationMs: Math.max(0, now - step.startedAt) }
            : {}),
        })),
      );
    }
    case "tool_start": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) =>
        updateLastStep(message, (step) => {
          const card: UiToolCall = {
            callId: event.call.id,
            name: event.call.name,
            argsText: JSON.stringify(event.call.arguments, null, 2),
            status: "running",
            startedAt: Date.now(),
          };
          const index = step.toolCalls.findIndex((tool) => tool.callId === event.call.id);
          const toolCalls =
            index >= 0
              ? step.toolCalls.map((tool, i) => (i === index ? card : tool))
              : [...step.toolCalls, card];
          return { ...step, toolCalls };
        }),
      );
    }
    case "tool_result": {
      const { state: next, id } = ensureActive(state);
      const now = Date.now();
      return updateAssistant(next, id, (message) =>
        updateLastStep(message, (step) => {
          const status: UiToolCall["status"] = event.ok ? "done" : "error";
          const index = step.toolCalls.findIndex((tool) => tool.callId === event.callId);
          const images = event.images && event.images.length > 0 ? event.images : undefined;
          const toolCalls =
            index >= 0
              ? step.toolCalls.map((tool, i) =>
                  i === index
                    ? {
                        ...tool,
                        status,
                        result: event.content,
                        ...(images ? { images } : {}),
                        endedAt: now,
                      }
                    : tool,
                )
              : [
                  ...step.toolCalls,
                  {
                    callId: event.callId,
                    name: event.name,
                    argsText: "（操作未执行）",
                    status,
                    result: event.content,
                    ...(images ? { images } : {}),
                  } satisfies UiToolCall,
                ];
          return { ...step, toolCalls };
        }),
      );
    }
    case "done": {
      let next = state;
      if (state.activeAssistantId) {
        const now = Date.now();
        next = updateAssistant(next, state.activeAssistantId, (message) => ({
          ...closeLastStep(message, now),
          streaming: false,
          ...(event.meta ? { meta: event.meta } : {}),
        }));
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    case "aborted": {
      let next = state;
      if (state.activeAssistantId) {
        next = updateAssistant(next, state.activeAssistantId, (message) => {
          const hasOutput = message.steps.some(
            (step) => step.content.length > 0 || step.toolCalls.length > 0,
          );
          const stoppedMessage = hasOutput
            ? message
            : updateLastStep(message, (step) => ({
                ...step,
                content: step.content || "（已停止）",
              }));
          return {
            ...closeLastStep(stoppedMessage, Date.now()),
            streaming: false,
            ...(event.meta ? { meta: event.meta } : {}),
          };
        });
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    case "error": {
      let next = state;
      if (state.activeAssistantId) {
        const now = Date.now();
        next = updateAssistant(next, state.activeAssistantId, (message) => ({
          ...closeLastStep(message, now),
          streaming: false,
          error: event.message,
          ...(event.meta ? { meta: event.meta } : {}),
        }));
      } else {
        const seq = state.seq + 1;
        next = {
          ...state,
          seq,
          messages: [
            ...state.messages,
            {
              id: `a-${seq}`,
              role: "assistant",
              steps: [],
              streaming: false,
              error: event.message,
              ...(event.meta ? { meta: event.meta } : {}),
            },
          ],
        };
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    default:
      return state;
  }
}

function reducer(state: UiState, action: Action): UiState {
  switch (action.type) {
    case "local_submit": {
      const seq = state.seq + 1;
      return {
        ...state,
        seq,
        messages: [
          ...state.messages,
          {
            id: `u-${seq}`,
            role: "user",
            content: action.text,
            timestamp: action.timestamp,
            ...(action.images && action.images.length > 0 ? { images: action.images } : {}),
            ...(action.contexts && action.contexts.length > 0
              ? { contexts: action.contexts }
              : {}),
          },
        ],
        activeAssistantId: null,
        pendingApprovals: [],
        busy: true,
      };
    }
    case "local_reset":
      return { ...INITIAL_STATE, seq: state.seq + 1 };
    case "load_session": {
      const built = buildUiStateFromEvents(action.events);
      return { ...built, busy: state.busy };
    }
    case "sync_busy":
      return { ...state, busy: action.busy };
    case "approval_request":
      return {
        ...state,
        busy: true,
        pendingApprovals: [
          ...state.pendingApprovals.filter((request) => request.id !== action.request.id),
          action.request,
        ],
      };
    case "approval_resolved":
      return {
        ...state,
        pendingApprovals: state.pendingApprovals.filter(
          (request) => request.id !== action.requestId,
        ),
      };
    case "agent_event":
      return applyAgentEvent(state, action.event);
    default:
      return state;
  }
}

const TOOL_STATUS_TEXT: Record<UiToolCall["status"], string> = {
  running: "执行中...",
  done: "完成",
  error: "失败",
};

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.max(0, Math.round(ms))} ms`;
  }
  if (ms < 60000) {
    return `${(ms / 1000).toFixed(1)} s`;
  }
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number, length = 2): string => String(value).padStart(length, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

function formatSessionTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "";
  }
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

interface SessionHistoryPanelProps {
  sessions: SessionSummary[];
  activeId: string | null;
  openIds: string[];
  busy: boolean;
  editingId: string | null;
  editingTitle: string;
  confirmDeleteId: string | null;
  onLoad: (id: string) => void;
  onStartRename: (session: SessionSummary) => void;
  onEditingTitleChange: (title: string) => void;
  onSubmitRename: (id: string) => void;
  onCancelRename: () => void;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
}

function SessionHistoryPanel({
  sessions,
  activeId,
  openIds,
  busy,
  editingId,
  editingTitle,
  confirmDeleteId,
  onLoad,
  onStartRename,
  onEditingTitleChange,
  onSubmitRename,
  onCancelRename,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: SessionHistoryPanelProps) {
  return (
    <div className="history-panel">
      {sessions.length === 0 && (
        <div className="history-empty">
          <History size={18} strokeWidth={1.5} aria-hidden="true" />
          <span>暂无历史会话，点击标题栏 + 新建会话</span>
        </div>
      )}
      {sessions.map((session) => {
        const isActive = session.id === activeId;
        const isOpen = openIds.includes(session.id);
        const isEditing = editingId === session.id;
        const isConfirming = confirmDeleteId === session.id;
        return (
          <div
            key={session.id}
            className={`history-item${isActive ? " active" : ""}${busy ? " busy" : ""}`}
          >
            {isEditing ? (
              <form
                className="history-edit"
                onSubmit={(event) => {
                  event.preventDefault();
                  onSubmitRename(session.id);
                }}
              >
                <input
                  autoFocus
                  value={editingTitle}
                  maxLength={40}
                  onChange={(event) => onEditingTitleChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      onCancelRename();
                    }
                  }}
                  aria-label="会话标题"
                />
                <button
                  type="submit"
                  className="history-action"
                  title="保存"
                  aria-label="保存"
                  disabled={!editingTitle.trim()}
                >
                  <Check size={12} strokeWidth={2} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="history-action"
                  title="取消"
                  aria-label="取消"
                  onClick={onCancelRename}
                >
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              </form>
            ) : isConfirming ? (
              <>
                <span className="history-confirm-label">删除该会话？</span>
                <div className="history-confirm-actions">
                  <button
                    type="button"
                    className="history-confirm-delete"
                    onClick={() => onConfirmDelete(session.id)}
                  >
                    删除
                  </button>
                  <button
                    type="button"
                    className="history-confirm-cancel"
                    onClick={onCancelDelete}
                  >
                    取消
                  </button>
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="history-main"
                  disabled={busy}
                  onClick={() => onLoad(session.id)}
                  title={session.title}
                >
                  <span className="history-title-row">
                    {isOpen && <span className="history-open-dot" title="已在标签页打开" />}
                    <span className="history-title">{session.title}</span>
                  </span>
                  <span className="history-meta">
                    {formatSessionTime(session.updatedAt)} · {session.stepCount} 步
                    {session.model ? ` · ${session.model}` : ""}
                  </span>
                </button>
                <div className="history-actions">
                  <button
                    type="button"
                    className="history-action"
                    title="重命名"
                    aria-label="重命名"
                    disabled={busy}
                    onClick={() => onStartRename(session)}
                  >
                    <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="history-action danger"
                    title="删除"
                    aria-label="删除"
                    disabled={busy}
                    onClick={() => onRequestDelete(session.id)}
                  >
                    <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

function configModelLabel(config: PublicConfig | null): string {
  if (!config) {
    return "";
  }
  return config.provider === "mock" ? "Mock 模型" : config.model || "(未设置模型)";
}

const CURRENCY_SYMBOLS: Record<string, string> = { CNY: "¥", USD: "$" };

function formatBalance(balance: ProviderBalance): string {
  const symbol = balance.currency
    ? (CURRENCY_SYMBOLS[balance.currency] ?? `${balance.currency} `)
    : "";
  return `${symbol}${balance.amount}`;
}

function truncateText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n...(已截断)` : text;
}

function formatTokenCount(value: number): string {
  return value.toLocaleString("en-US");
}

interface UsageBreakdown {
  total: number;
  input: number;
  cachedHit: number;
  cachedMiss: number;
  output: number;
  reasoning: number;
  /** 正文与工具调用参数由剩余输出按字符权重估算拆分，API 不直接提供 */
  text: number;
  toolArgs: number;
  splitEstimated: boolean;
}

interface UsageBreakdownLines {
  total: string;
  input: string;
  inputTip: string;
  output: string;
  outputTip: string;
}

const CJK_PATTERN = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u;

/** 粗略估算文本 token 权重，仅用于在正文与工具参数之间按比例分配剩余输出 token */
function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) {
      cjk += 1;
    } else if (!/\s/.test(ch)) {
      other += 1;
    }
  }
  return cjk + other / 4;
}

function emptyUsageBreakdown(): UsageBreakdown {
  return {
    total: 0,
    input: 0,
    cachedHit: 0,
    cachedMiss: 0,
    output: 0,
    reasoning: 0,
    text: 0,
    toolArgs: 0,
    splitEstimated: false,
  };
}

function hasUsage(usage: TokenUsage | undefined): usage is TokenUsage {
  return !!usage && (usage.promptTokens > 0 || usage.completionTokens > 0);
}

/** 把一个或多个 Step 的 usage 累加到 breakdown，返回是否包含有效用量 */
function accumulateUsageBreakdown(
  acc: UsageBreakdown,
  steps: UiAssistantStep[],
): boolean {
  let any = false;
  for (const step of steps) {
    const usage = step.usage;
    if (!hasUsage(usage)) {
      continue;
    }
    any = true;
    const input = Math.max(0, usage.promptTokens);
    const hit = Math.min(Math.max(0, usage.cachedTokens ?? 0), input);
    const output = Math.max(0, usage.completionTokens);
    const reasoning = Math.min(Math.max(0, usage.reasoningTokens ?? 0), output);
    const rest = output - reasoning;
    acc.input += input;
    acc.cachedHit += hit;
    acc.cachedMiss += input - hit;
    acc.output += output;
    acc.reasoning += reasoning;
    acc.total += input + output;
    if (rest <= 0) {
      continue;
    }
    const textWeight = estimateTextTokens(step.content);
    const argsWeight = step.toolCalls.reduce(
      (sum, tool) => sum + estimateTextTokens(tool.argsText),
      0,
    );
    if (textWeight > 0 && argsWeight > 0) {
      acc.splitEstimated = true;
      const textTokens = Math.round((rest * textWeight) / (textWeight + argsWeight));
      acc.text += textTokens;
      acc.toolArgs += rest - textTokens;
    } else if (argsWeight > 0) {
      acc.toolArgs += rest;
    } else {
      acc.text += rest;
    }
  }
  return any;
}

function formatUsageBreakdown(breakdown: UsageBreakdown): UsageBreakdownLines {
  const approx = breakdown.splitEstimated ? "≈" : "";
  const hitRate =
    breakdown.input > 0
      ? `${((breakdown.cachedHit / breakdown.input) * 100).toFixed(1)}%`
      : "—";
  return {
    total: `总：${formatTokenCount(breakdown.total)}`,
    input: `输入：${formatTokenCount(breakdown.input)}`,
    inputTip: `缓存命中率 ${hitRate} · 命中 ${formatTokenCount(breakdown.cachedHit)} · 未命中 ${formatTokenCount(breakdown.cachedMiss)}`,
    output: `输出：${formatTokenCount(breakdown.output)}`,
    outputTip: `思考 ${formatTokenCount(breakdown.reasoning)} · 正文 ${approx}${formatTokenCount(breakdown.text)} · 工具调用参数 ${approx}${formatTokenCount(breakdown.toolArgs)}`,
  };
}

/** 带悬停明细的用量片段；tooltip 通过 portal 挂到 body，避免被透明/滚动容器裁切 */
function UsageTip({ text, tip }: { text: string; tip: string }) {
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const show = (): void => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    const halfWidth = 140;
    const left = Math.min(
      Math.max(rect.left + rect.width / 2, halfWidth + 8),
      window.innerWidth - halfWidth - 8,
    );
    setPosition({ left, top: rect.top - 6 });
  };
  return (
    <span
      ref={anchorRef}
      className="usage-tip"
      onMouseEnter={show}
      onMouseLeave={() => setPosition(null)}
    >
      {text}
      {position &&
        createPortal(
          <span
            className="usage-tooltip"
            style={{ left: position.left, top: position.top }}
            role="tooltip"
          >
            {tip}
          </span>,
          document.body,
        )}
    </span>
  );
}

function formatTokenSpeed(speed: number): string {
  if (!Number.isFinite(speed) || speed <= 0) {
    return "";
  }
  const rounded = speed >= 100 ? Math.round(speed) : Math.round(speed * 10) / 10;
  return `${rounded.toLocaleString("en-US")} tok/s`;
}

function summarizeSessionUsage(messages: UiMessage[]): {
  turns: number;
  breakdown?: UsageBreakdown;
  speed?: number;
} {
  let turns = 0;
  const breakdown = emptyUsageBreakdown();
  let hasAnyUsage = false;
  let outputTokens = 0;
  let generationMs = 0;
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    for (const step of message.steps) {
      if (!step.usage || step.generationMs === undefined || step.generationMs <= 0) {
        continue;
      }
      const stepOutputTokens =
        step.usage.completionTokens || step.usage.reasoningTokens || 0;
      if (stepOutputTokens > 0) {
        outputTokens += stepOutputTokens;
        generationMs += step.generationMs;
      }
    }
    if (accumulateUsageBreakdown(breakdown, message.steps)) {
      turns += 1;
      hasAnyUsage = true;
    }
  }
  const speed =
    generationMs > 0 && outputTokens > 0 ? outputTokens / (generationMs / 1000) : undefined;
  return {
    turns,
    ...(hasAnyUsage ? { breakdown } : {}),
    ...(speed !== undefined ? { speed } : {}),
  };
}

function toolDurationMs(tool: UiToolCall): number | undefined {
  if (tool.startedAt === undefined || tool.endedAt === undefined) {
    return undefined;
  }
  return Math.max(0, tool.endedAt - tool.startedAt);
}

function toolErrorSummary(tool: UiToolCall): string | undefined {
  if (tool.status !== "error" || !tool.result) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(tool.result) as Record<string, unknown>;
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim().split(/\r?\n/)[0]!.slice(0, 80);
    }
    if (typeof parsed.exitCode === "number") {
      const stderr = typeof parsed.stderr === "string" ? parsed.stderr.trim() : "";
      const firstLine = stderr ? stderr.split(/\r?\n/)[0]!.slice(0, 60) : "";
      return firstLine ? `exit ${parsed.exitCode} · ${firstLine}` : `exit ${parsed.exitCode}`;
    }
  } catch {
    // 非 JSON 结果按纯文本处理
  }
  return tool.result.trim().split(/\r?\n/)[0]?.slice(0, 80);
}

function extractSources(tool: UiToolCall): Array<{ title: string; url: string }> {
  if (tool.name !== "web_search" || tool.status !== "done" || !tool.result) {
    return [];
  }
  try {
    const parsed = JSON.parse(tool.result) as { results?: unknown };
    if (!Array.isArray(parsed.results)) {
      return [];
    }
    return parsed.results.flatMap((item) => {
      const record = item as { title?: unknown; url?: unknown };
      if (typeof record.url !== "string" || !/^https?:\/\//i.test(record.url)) {
        return [];
      }
      const title =
        typeof record.title === "string" && record.title ? record.title : record.url;
      return [{ title, url: record.url }];
    });
  } catch {
    return [];
  }
}

/** 将消息区域 DOM 序列化为可独立打开的 HTML 片段，去除交互状态并补全来源链接 */
function buildExportBody(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".cursor, .thinking").forEach((element) => element.remove());
  clone.querySelectorAll<HTMLButtonElement>(".source-link").forEach((button) => {
    const url = button.getAttribute("title") ?? "";
    if (!/^https?:\/\//i.test(url)) {
      return;
    }
    const link = document.createElement("a");
    link.className = button.className;
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = button.textContent;
    button.replaceWith(link);
  });
  // 图片预览按钮在静态导出中无交互，替换为同样式的 span，保留图片与编号
  clone.querySelectorAll(".image-hover-hint").forEach((element) => element.remove());
  clone.querySelectorAll<HTMLButtonElement>(".message-image-item, .tool-image-item").forEach((button) => {
    const wrapper = document.createElement("span");
    wrapper.className = button.className;
    wrapper.innerHTML = button.innerHTML;
    button.replaceWith(wrapper);
  });
  return `<div class="export-page"><div class="messages">${clone.innerHTML}</div></div>`;
}

function FoldChevron() {
  return <ChevronDown className="fold-chevron" size={12} strokeWidth={1.75} aria-hidden="true" />;
}

interface ImagePreviewRequest {
  dataUrl: string;
  title?: string;
}

interface ImagePreviewContextValue {
  open: (request: ImagePreviewRequest) => void;
}

const ImagePreviewContext = createContext<ImagePreviewContextValue>({ open: () => {} });

/** 图片大图预览弹窗：点击遮罩、关闭按钮或按 Esc 关闭 */
function ImageLightbox({
  preview,
  onClose,
}: {
  preview: ImagePreviewRequest;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={preview.title ? `图片预览：${preview.title}` : "图片预览"}
      onClick={onClose}
    >
      <button
        type="button"
        className="image-lightbox-close"
        title="关闭"
        aria-label="关闭"
        onClick={onClose}
      >
        <X size={16} strokeWidth={2} aria-hidden="true" />
      </button>
      <img
        className="image-lightbox-img"
        src={preview.dataUrl}
        alt={preview.title ?? "图片预览"}
        onClick={(event) => event.stopPropagation()}
      />
      {preview.title && <div className="image-lightbox-caption">{preview.title}</div>}
    </div>,
    document.body,
  );
}

/** 会话图片悬停时显示的「查看大图」提示（仅视觉反馈，随图片按钮一起触发点击预览） */
function ImageHoverHint() {
  return (
    <span className="image-hover-hint" aria-hidden="true">
      <span className="image-hover-hint-mark">
        <ZoomIn size={12} strokeWidth={2} aria-hidden="true" />
        查看大图
      </span>
    </span>
  );
}

interface AskUserContextValue {
  busy: boolean;
  answer: (requestId: string, response: UserQuestionResponse) => void;
}

const AskUserContext = createContext<AskUserContextValue | null>(null);

function parseAskUserQuestions(argsText: string): UserQuestion[] | null {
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

function AskUserToolCard({ tool, questions }: { tool: UiToolCall; questions: UserQuestion[] }) {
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

function ToolCard({ tool }: { tool: UiToolCall }) {
  const imagePreview = useContext(ImagePreviewContext);
  const askQuestions = tool.name === "ask_user" ? parseAskUserQuestions(tool.argsText) : null;
  if (askQuestions) {
    return <AskUserToolCard tool={tool} questions={askQuestions} />;
  }
  const sources = extractSources(tool);
  const durationMs = toolDurationMs(tool);
  const errorSummary = toolErrorSummary(tool);
  return (
    <details className="fold-block tool-fold" open={tool.status === "error"}>
      <summary className="fold-summary">
        <FoldChevron />
        <Wrench className="fold-icon" size={12} strokeWidth={1.75} aria-hidden="true" />
        <span className="fold-title">工具 - {tool.name}</span>
        <span className="fold-meta">
          {durationMs !== undefined && (
            <span className="fold-duration">{formatDuration(durationMs)}</span>
          )}
          <span
            className={`fold-status status-${tool.status}`}
            title={errorSummary ?? undefined}
          >
            {TOOL_STATUS_TEXT[tool.status]}
            {errorSummary ? ` · ${errorSummary}` : ""}
          </span>
        </span>
      </summary>
      <div className="fold-body tool-fold-body">
        {sources.length > 0 && (
          <div className="tool-sources">
            {sources.map((source, index) => (
              <button
                key={`${source.url}-${index}`}
                className="source-link"
                title={source.url}
                onClick={() => vscode.postMessage({ type: "open_url", url: source.url })}
              >
                {index + 1}. {source.title}
              </button>
            ))}
          </div>
        )}
        {tool.images && tool.images.length > 0 && (
          <>
            <div className="tool-section-label">图片</div>
            <div className="tool-images">
              {tool.images.map((image, index) => (
                <button
                  type="button"
                  key={`${image.name ?? "image"}-${index}`}
                  className="tool-image-item"
                  title={`查看大图 · ${imageMetaTitle(image, index)}`}
                  aria-label={`查看大图：${image.name ?? `图片 ${index + 1}`}`}
                  onClick={() =>
                    imagePreview.open({
                      dataUrl: image.dataUrl,
                      title: imageMetaTitle(image, index),
                    })
                  }
                >
                  <img
                    src={image.dataUrl}
                    alt={image.name ?? `图片 ${index + 1}`}
                    title={imageMetaTitle(image, index)}
                  />
                  <ImageHoverHint />
                </button>
              ))}
            </div>
          </>
        )}
        <div className="tool-section-label">参数</div>
        <pre>{tool.argsText}</pre>
        {tool.result !== undefined && (
          <>
            <div className="tool-section-label">结果</div>
            <pre>{truncateText(tool.result, 4000)}</pre>
          </>
        )}
      </div>
    </details>
  );
}

function AssistantStepView({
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
  const [open, setOpen] = useState(true);
  const reasoningActive =
    isActiveStep && step.content.length === 0 && step.toolCalls.length === 0;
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
          <div className="fold-body reasoning-content">{step.reasoning}</div>
        </details>
      )}
      {step.content.length > 0 && (
        <div className="assistant-bubble">
          <MarkdownView content={step.content} />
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

function AssistantMessageView({ message }: { message: UiAssistantMessage }) {
  const [traceOpen, setTraceOpen] = useState(true);
  const lastStepIndex = message.steps.length - 1;
  const finalStep = lastStepIndex >= 0 ? message.steps[lastStepIndex] : undefined;
  // 最后一个 Step 作为本轮最终输出放在执行过程之外，不随「执行过程」一起折叠
  const traceSteps = message.steps.slice(0, lastStepIndex);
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
                isActiveStep={false}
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

/** 在 contenteditable 输入区里构造与消息中一致的内联文件引用 chip */
function createComposerChip(item: ChatContextItem): HTMLElement {
  const chip = createFileRefElement(item);
  chip.contentEditable = "false";
  chip.dataset.contextKey = contextKey(item);
  return chip;
}

function MessageView({ message }: { message: UiMessage }) {
  const imagePreview = useContext(ImagePreviewContext);
  if (message.role === "user") {
    const contentParts = splitContentWithContexts(message.content, message.contexts);
    const hasText = contentParts.some(
      (part) => part.type === "context" || part.text.trim().length > 0,
    );
    return (
      <div className="message user-message">
        {message.images && message.images.length > 0 && (
          <div className="message-images">
            {message.images.map((image, index) => (
              <button
                type="button"
                key={`${image.name ?? "image"}-${index}`}
                className="message-image-item"
                title={`查看大图 · ${imageMetaTitle(image, index)}`}
                aria-label={`查看大图：${image.name ?? `图片 ${index + 1}`}`}
                onClick={() =>
                  imagePreview.open({
                    dataUrl: image.dataUrl,
                    title: imageMetaTitle(image, index),
                  })
                }
              >
                <img
                  src={image.dataUrl}
                  alt={image.name ?? `图片 ${index + 1}`}
                  title={imageMetaTitle(image, index)}
                />
                <span className="message-image-index" aria-hidden="true">
                  {index + 1}
                </span>
                <ImageHoverHint />
              </button>
            ))}
          </div>
        )}
        {hasText && (
          <div className="bubble">
            {contentParts.map((part, index) =>
              part.type === "context" ? (
                <FileRefChip key={`ctx-${index}-${contextKey(part.item)}`} item={part.item} />
              ) : (
                <Fragment key={`text-${index}`}>{part.text}</Fragment>
              ),
            )}
          </div>
        )}
        {message.timestamp !== undefined && (
          <div className="user-message-time">{formatTimestamp(message.timestamp)}</div>
        )}
      </div>
    );
  }

  return <AssistantMessageView message={message} />;
}

function ApprovalCard({
  request,
  onRespond,
}: {
  request: ApprovalRequest;
  onRespond: (requestId: string, approved: boolean) => void;
}) {
  return (
    <div className="approval-card">
      <div className="approval-title">需要审批</div>
      <div className="approval-summary">{request.summary}</div>
      <details className="tool-details">
        <summary>查看参数</summary>
        <pre>{JSON.stringify(request.arguments, null, 2)}</pre>
      </details>
      {request.preview && <pre className="approval-preview">{request.preview}</pre>}
      <div className="approval-actions">
        <button className="btn primary" onClick={() => onRespond(request.id, true)}>
          允许
        </button>
        <button className="btn secondary" onClick={() => onRespond(request.id, false)}>
          拒绝
        </button>
      </div>
    </div>
  );
}

interface DraftConfig {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  searchProvider: SearchProviderId;
  searchApiKey: string;
  supportsVision: boolean;
  contextWindow: string;
}

function SettingsPanel({
  draft,
  config,
  onChange,
  onSave,
}: {
  draft: DraftConfig;
  config: PublicConfig | null;
  onChange: (patch: Partial<DraftConfig>) => void;
  onSave: () => void;
}) {
  return (
    <div className="settings-panel">
      <div className="settings-title">模型设置</div>
      <label className="field">
        <span>Provider</span>
        <select
          value={draft.provider}
          onChange={(event) => onChange({ provider: event.target.value as AgentProvider })}
        >
          <option value="mock">Mock（离线演示）</option>
          <option value="openai">OpenAI 兼容接口</option>
        </select>
      </label>
      <label className="field">
        <span>Base URL</span>
        <input
          value={draft.baseUrl}
          onChange={(event) => onChange({ baseUrl: event.target.value })}
          placeholder="https://api.openai.com/v1"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>模型</span>
        <input
          value={draft.model}
          onChange={(event) => onChange({ model: event.target.value })}
          placeholder="gpt-4o-mini"
          spellCheck={false}
        />
      </label>
      <label className="checkbox-field" title="关闭后，对话中的图片不会发送给模型，而是以文本占位说明省略">
        <input
          type="checkbox"
          checked={draft.supportsVision}
          onChange={(event) => onChange({ supportsVision: event.target.checked })}
        />
        <span>支持图片输入（视觉）</span>
      </label>
      <label className="field">
        <span>上下文窗口（tokens）</span>
        <input
          type="number"
          min={1024}
          step={1024}
          value={draft.contextWindow}
          onChange={(event) => onChange({ contextWindow: event.target.value })}
          placeholder={String(DEFAULT_CONTEXT_WINDOW)}
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>API Key</span>
        <input
          type="password"
          value={draft.apiKey}
          onChange={(event) => onChange({ apiKey: event.target.value })}
          placeholder={config?.hasApiKey ? "已保存，留空保持不变" : "sk-..."}
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>联网搜索</span>
        <select
          value={draft.searchProvider}
          onChange={(event) =>
            onChange({ searchProvider: event.target.value as SearchProviderId })
          }
        >
          <option value="deepseek">DeepSeek Search API</option>
          <option value="off">关闭</option>
        </select>
      </label>
      {draft.searchProvider !== "off" && (
        <label className="field">
          <span>搜索 API Key（可选）</span>
          <input
            type="password"
            value={draft.searchApiKey}
            onChange={(event) => onChange({ searchApiKey: event.target.value })}
            placeholder={
              config?.hasSearchApiKey ? "已保存，留空保持不变" : "留空则复用上方模型 API Key"
            }
            spellCheck={false}
          />
        </label>
      )}
      <div className="settings-hint">
        Mock 模式无需 API Key，可离线验证完整 Agent 链路。OpenAI 兼容模式支持任何提供
        /chat/completions 的服务（如 OpenAI、DeepSeek、本地模型网关）。
        「支持图片输入」仅在所选模型具备视觉能力时开启；关闭后图片会被省略并以文本占位告知模型。
        「上下文窗口」用于估算上下文预算，超出时自动裁剪较早历史与超长工具结果，建议与模型实际窗口一致。
        联网搜索通过 DeepSeek Search / Fetch API 获取实时信息，搜索词与抓取的网页地址会发送给该服务；
        未单独配置搜索 API Key 时复用上方模型 API Key。
      </div>
      <div className="settings-actions">
        <button className="btn primary" onClick={onSave}>
          保存
        </button>
      </div>
    </div>
  );
}

function describeCameraError(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "摄像头权限被拒绝，请在浏览器地址栏的站点设置中允许访问摄像头后重试";
      case "NotFoundError":
      case "OverconstrainedError":
        return "未检测到可用的摄像头";
      case "NotReadableError":
        return "摄像头被其他程序占用或无法启动";
    }
  }
  return error instanceof Error ? `打开摄像头失败：${error.message}` : "打开摄像头失败";
}

function CameraCapture({
  onCapture,
  onClose,
}: {
  onCapture: (file: File) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [status, setStatus] = useState<"starting" | "ready" | "error">("starting");
  const [framesReady, setFramesReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      if (!cancelled) {
        setStatus("error");
        setError(
          "等待摄像头授权超时。当前浏览器环境可能不支持摄像头（如 IDE 内置浏览器），请改用 Edge 或 Chrome 等浏览器打开，或检查站点摄像头权限后重试。",
        );
      }
    }, CAMERA_START_TIMEOUT_MS);
    const stopStream = () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        window.clearTimeout(timer);
        setStatus("error");
        setError("当前环境不支持摄像头访问（需要 HTTPS 或 localhost 访问）");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
          audio: false,
        });
        window.clearTimeout(timer);
        if (cancelled || timedOut) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          void video.play().catch(() => undefined);
        }
        setStatus("ready");
      } catch (err) {
        window.clearTimeout(timer);
        if (!cancelled && !timedOut) {
          setStatus("error");
          setError(describeCameraError(err));
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      stopStream();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const capture = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      setStatus("error");
      setError("截图失败，请重试");
      return;
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setStatus("error");
          setError("截图失败，请重试");
          return;
        }
        onCapture(new File([blob], `camera-${Date.now()}.jpg`, { type: "image/jpeg" }));
      },
      "image/jpeg",
      0.92,
    );
  };

  return (
    <div className="camera-overlay" role="dialog" aria-modal="true" aria-label="摄像头拍照">
      <div className="camera-modal">
        <div className="camera-title">摄像头拍照</div>
        <div className="camera-preview">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={() => setFramesReady(true)}
          />
          {status === "starting" && <div className="camera-placeholder">正在打开摄像头…</div>}
          {status === "error" && (
            <div className="camera-placeholder camera-placeholder-error">{error}</div>
          )}
        </div>
        <div className="camera-actions">
          <button
            className="btn primary"
            onClick={capture}
            disabled={status !== "ready" || !framesReady}
          >
            截图
          </button>
          <button className="btn secondary" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

export type ViewKind = "session" | "history" | "settings" | "capabilities";

interface NoticeState {
  level: "info" | "error";
  message: string;
}

function NoticeBanner({
  notice,
  onClose,
}: {
  notice: NoticeState | null;
  onClose: () => void;
}) {
  if (!notice) {
    return null;
  }
  return (
    <div className={`notice notice-${notice.level}`}>
      <span>{notice.message}</span>
      <button className="notice-close" onClick={onClose}>
        关闭
      </button>
    </div>
  );
}

function SessionApp() {
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [balance, setBalance] = useState<ProviderBalance | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [imagePreview, setImagePreview] = useState<ImagePreviewRequest | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [details, setDetails] = useState<SessionDetails | null>(null);
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [composerUi, setComposerUi] = useState({ empty: true, canSend: false });
  const [availableSkills, setAvailableSkills] = useState<AvailableSkillInfo[]>([]);
  const [composerSlashQuery, setComposerSlashQuery] = useState<string | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const composerSegmentsRef = useRef<ComposerContentSegment[]>([]);
  const composingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const detailsOverlayRef = useRef<HTMLDivElement | null>(null);

  const updateComposerUi = (segments: ComposerContentSegment[]) => {
    const empty = segments.every(
      (segment) => segment.type === "text" && segment.text.length === 0,
    );
    const canSend = segments.some(
      (segment) =>
        segment.type === "context" ||
        (segment.type === "text" && segment.text.trim().length > 0),
    );
    const rawText = segments
      .filter((segment): segment is { type: "text"; text: string } => segment.type === "text")
      .map((segment) => segment.text)
      .join("");
    const slash = /^\/([a-z0-9-]*)$/.exec(rawText);
    setComposerSlashQuery(slash ? slash[1]! : null);
    setComposerUi({ empty, canSend });
  };

  /** 从 contenteditable DOM 读取当前输入内容（文本 + 内联 chip） */
  const readComposerSegments = (): ComposerContentSegment[] => {
    const root = composerRef.current;
    if (!root) {
      return [];
    }
    const chipMap = new Map<string, ChatContextItem>();
    for (const segment of composerSegmentsRef.current) {
      if (segment.type === "context") {
        chipMap.set(contextKey(segment.item), segment.item);
      }
    }
    const segments: ComposerContentSegment[] = [];
    const pushText = (text: string) => {
      if (!text) {
        return;
      }
      const last = segments[segments.length - 1];
      if (last && last.type === "text") {
        last.text += text;
      } else {
        segments.push({ type: "text", text });
      }
    };
    let hasContent = false;
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? "";
        if (text) {
          pushText(text);
          hasContent = true;
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return;
      }
      const element = node as HTMLElement;
      if (element.classList.contains("file-ref")) {
        const item = chipMap.get(element.dataset.contextKey ?? "");
        if (item) {
          segments.push({ type: "context", item });
          hasContent = true;
        }
        return;
      }
      if (element.tagName === "BR") {
        pushText("\n");
        hasContent = true;
        return;
      }
      const isBlock = element.tagName === "DIV" || element.tagName === "P";
      if (isBlock && hasContent) {
        pushText("\n");
      }
      for (const child of Array.from(element.childNodes)) {
        walk(child);
      }
    };
    for (const child of Array.from(root.childNodes)) {
      walk(child);
    }
    return segments;
  };

  const renderComposer = (segments: ComposerContentSegment[]) => {
    const root = composerRef.current;
    composerSegmentsRef.current = segments;
    if (root) {
      const fragment = document.createDocumentFragment();
      for (const segment of segments) {
        if (segment.type === "text") {
          if (segment.text) {
            fragment.appendChild(document.createTextNode(segment.text));
          }
        } else {
          fragment.appendChild(createComposerChip(segment.item));
        }
      }
      root.replaceChildren(fragment);
    }
    updateComposerUi(segments);
  };

  const syncComposerFromDom = () => {
    const segments = readComposerSegments();
    composerSegmentsRef.current = segments;
    updateComposerUi(segments);
  };

  const appendContextToComposer = (item: ChatContextItem) => {
    const current = readComposerSegments();
    const key = contextKey(item);
    if (
      current.some((segment) => segment.type === "context" && contextKey(segment.item) === key)
    ) {
      return;
    }
    const next = [...current];
    // 去掉末尾残留的空白/换行，避免上下文 chip 被推到下一行
    while (next.length > 0) {
      const last = next[next.length - 1]!;
      if (last.type !== "text") {
        break;
      }
      const trimmed = last.text.replace(/\s+$/, "");
      if (trimmed === last.text) {
        break;
      }
      if (trimmed) {
        next[next.length - 1] = { type: "text", text: trimmed };
        break;
      }
      next.pop();
    }
    const last = next[next.length - 1];
    if (last && last.type === "text" && last.text.length > 0 && !/\s$/.test(last.text)) {
      next.push({ type: "text", text: " " });
    }
    next.push({ type: "context", item });
    next.push({ type: "text", text: " " });
    renderComposer(next);
    const root = composerRef.current;
    if (root && document.activeElement === root) {
      try {
        const range = document.createRange();
        range.selectNodeContents(root);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      } catch {
        // 忽略选区恢复失败
      }
    }
  };

  const insertComposerPlainText = (text: string) => {
    const root = composerRef.current;
    if (!root) {
      return;
    }
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      if (root.contains(range.commonAncestorContainer)) {
        range.deleteContents();
        const node = document.createTextNode(text);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
        syncComposerFromDom();
        return;
      }
    }
    root.appendChild(document.createTextNode(text));
    syncComposerFromDom();
  };

  useEffect(() => {
    let pendingDelta = "";
    let frame = 0;
    const flushDeltas = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      if (!pendingDelta) {
        return;
      }
      const delta = pendingDelta;
      pendingDelta = "";
      dispatch({ type: "agent_event", event: { type: "text_delta", delta } });
    };

    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      if (message.type === "agent_event" && message.event.type === "text_delta") {
        pendingDelta += message.event.delta;
        if (!frame) {
          frame = requestAnimationFrame(flushDeltas);
        }
        return;
      }
      // 其余消息先冲刷已缓冲的流式文本，保证事件顺序
      flushDeltas();
      switch (message.type) {
        case "init": {
          setConfig(message.config);
          setSystemPrompt(message.systemPrompt ?? "");
          setAvailableSkills(message.skills ?? []);
          dispatch({ type: "sync_busy", busy: message.busy });
          break;
        }
        case "available_skills": {
          setAvailableSkills(message.skills);
          break;
        }
        case "agent_event": {
          dispatch({ type: "agent_event", event: message.event });
          break;
        }
        case "approval_request": {
          dispatch({ type: "approval_request", request: message.request });
          break;
        }
        case "approval_resolved": {
          dispatch({
            type: "approval_resolved",
            requestId: message.requestId,
            approved: message.approved,
          });
          break;
        }
        case "config_saved": {
          setConfig(message.config);
          setBalance(null);
          break;
        }
        case "balance": {
          setBalance(message.balance);
          break;
        }
        case "session_loaded": {
          dispatch({ type: "load_session", events: message.events });
          setAttachments([]);
          renderComposer(
            readComposerSegments().filter(
              (segment): segment is { type: "text"; text: string } => segment.type === "text",
            ),
          );
          setCameraOpen(false);
          setNotice(null);
          break;
        }
        case "context_added": {
          appendContextToComposer(message.context);
          break;
        }
        case "session_details": {
          setDetails(message.details);
          break;
        }
        case "notice": {
          setNotice({ level: message.level, message: message.message });
          break;
        }
        case "normalize_image_request": {
          const { requestId, dataUrl, name } = message;
          void (async () => {
            try {
              const normalized = await normalizeImageFromDataUrl(dataUrl, name);
              vscode.postMessage({
                type: "normalize_image_response",
                requestId,
                image: {
                  dataUrl: normalized.dataUrl,
                  ...(normalized.name ? { name: normalized.name } : {}),
                  width: normalized.width,
                  height: normalized.height,
                },
              });
            } catch (error) {
              vscode.postMessage({
                type: "normalize_image_response",
                requestId,
                error: error instanceof Error ? error.message : "图片归一化失败",
              });
            }
          })();
          break;
        }
        default:
          break;
      }
    };

    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => {
      if (frame) {
        cancelAnimationFrame(frame);
      }
      window.removeEventListener("message", handler);
    };
  }, []);

  useEffect(() => {
    const element = listRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, [state.messages, state.pendingApprovals]);

  useEffect(() => {
    if (!detailsOpen) {
      return;
    }
    detailsOverlayRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setDetailsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detailsOpen]);

  const addFiles = async (files: File[]) => {
    const imageFiles = files.filter(
      (file) => file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name),
    );
    if (imageFiles.length === 0) {
      return;
    }
    const rejected: string[] = [];
    const accepted: File[] = [];
    let remaining = MAX_ATTACHMENTS - attachments.length;
    for (const file of imageFiles) {
      if (file.size > MAX_SOURCE_IMAGE_BYTES) {
        rejected.push(
          `${file.name || "图片"} 超过 ${Math.round(MAX_SOURCE_IMAGE_BYTES / 1024 / 1024)}MB 限制`,
        );
        continue;
      }
      if (remaining <= 0) {
        rejected.push(`最多添加 ${MAX_ATTACHMENTS} 张图片`);
        break;
      }
      accepted.push(file);
      remaining -= 1;
    }
    const loaded: ImageAttachment[] = [];
    for (const file of accepted) {
      try {
        const normalized = await normalizeImageFile(file);
        loaded.push({
          dataUrl: normalized.dataUrl,
          ...(normalized.name ? { name: normalized.name } : {}),
          width: normalized.width,
          height: normalized.height,
        });
      } catch (error) {
        rejected.push(
          `${file.name || "图片"}：${error instanceof Error ? error.message : "读取失败"}`,
        );
      }
    }
    if (loaded.length > 0) {
      setAttachments((current) => [...current, ...loaded]);
    }
    if (rejected.length > 0) {
      setNotice({ level: "error", message: rejected[0]! });
    }
  };

  const handleCameraCapture = (file: File) => {
    setCameraOpen(false);
    void addFiles([file]);
  };

  const submit = () => {
    const { content, contexts: contextItems } = buildContentFromSegments(readComposerSegments());
    const text = content.trim();
    if ((!text && attachments.length === 0) || state.busy) {
      return;
    }
    const images = attachments.length > 0 ? attachments : undefined;
    const pendingContexts = contextItems.length > 0 ? contextItems : undefined;
    dispatch({
      type: "local_submit",
      text,
      images,
      contexts: pendingContexts,
      timestamp: Date.now(),
    });
    vscode.postMessage({ type: "send_prompt", text, images, contexts: pendingContexts });
    renderComposer([]);
    setAttachments([]);
  };

  const respondApproval = (requestId: string, approved: boolean) => {
    vscode.postMessage({ type: "approval_response", requestId, approved });
  };

  const answerQuestion = (requestId: string, response: UserQuestionResponse) => {
    vscode.postMessage({ type: "answer_question", requestId, response });
  };

  const exportConversation = () => {
    const container = listRef.current;
    if (!container || state.messages.length === 0) {
      return;
    }
    vscode.postMessage({ type: "export_html", bodyHtml: buildExportBody(container) });
  };

  const openDetails = () => {
    setDetails(null);
    setDetailsOpen(true);
    vscode.postMessage({ type: "get_session_details" });
  };

  const sessionUsage = summarizeSessionUsage(state.messages);
  const sessionUsageLines = sessionUsage.breakdown
    ? formatUsageBreakdown(sessionUsage.breakdown)
    : undefined;

  return (
    <ImagePreviewContext.Provider value={{ open: (request) => setImagePreview(request) }}>
      <div className="agent-root">
        <NoticeBanner notice={notice} onClose={() => setNotice(null)} />

        <AskUserContext.Provider value={{ busy: state.busy, answer: answerQuestion }}>
        <div className="messages" ref={listRef}>
        {systemPrompt && (
          <details className="fold-block system-prompt-block">
            <summary className="fold-summary">
              <FoldChevron />
              <ScrollText className="fold-icon" size={12} strokeWidth={1.75} aria-hidden="true" />
              <span className="fold-title">系统提示词</span>
            </summary>
            <div className="fold-body">
              <pre>{systemPrompt}</pre>
            </div>
          </details>
        )}
        {state.messages.length === 0 && (
          <div className="empty-state">
            <h3>Native Agent POC</h3>
            <p>在下方输入任务，Agent 会读取工作区、调用工具并在需要时向你申请审批。</p>
            <p>
              默认使用 Mock 模型离线演示完整链路：read_file、write_file、edit_file、run_command。
            </p>
            <p>开启联网搜索后可使用 web_search、web_fetch 获取实时信息，回答会附带来源链接。</p>
            <p>在左侧“模型设置”中可切换为 OpenAI 兼容模型并配置联网搜索。</p>
            <p>
              在资源管理器中右键文件，或在编辑器选区上右键（快捷键 Ctrl+Alt+L / Cmd+Alt+L），可把文件或选中行添加到输入区作为上下文。
            </p>
          </div>
        )}
        {state.messages.map((message, index) => (
          <Fragment key={message.id}>
            {message.role === "user" && index > 0 && (
              <div className="turn-divider" aria-hidden="true">
                <span className="turn-divider-line" />
                <span className="turn-divider-dot" />
                <span className="turn-divider-line" />
              </div>
            )}
            <MessageView message={message} />
          </Fragment>
        ))}
        </div>
      </AskUserContext.Provider>

      {state.pendingApprovals.map((request) => (
        <ApprovalCard key={request.id} request={request} onRespond={respondApproval} />
      ))}

      <div
        className="composer"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          void addFiles(Array.from(event.dataTransfer.files));
        }}
      >
        {attachments.length > 0 && (
          <div className="attachment-list">
            {attachments.map((image, index) => (
              <div className="attachment-item" key={`${image.name ?? "image"}-${index}`}>
                <button
                  type="button"
                  className="attachment-preview"
                  title={`查看大图 · 图片 ${index + 1} · ${imageMetaTitle(image, index)}`}
                  aria-label={`查看大图：图片 ${index + 1}`}
                  onClick={() =>
                    setImagePreview({
                      dataUrl: image.dataUrl,
                      title: `图片 ${index + 1} · ${imageMetaTitle(image, index)}`,
                    })
                  }
                >
                  <img
                    src={image.dataUrl}
                    alt={image.name ?? `图片 ${index + 1}`}
                    title={`图片 ${index + 1} · ${imageMetaTitle(image, index)}`}
                  />
                  <span className="attachment-index" aria-hidden="true">
                    {index + 1}
                  </span>
                  {image.width && image.height && (
                    <span className="attachment-tokens">
                      ≈{estimateImageTokens(image.width, image.height).toLocaleString("en-US")}
                    </span>
                  )}
                  <span className="image-hover-hint" aria-hidden="true">
                    <ZoomIn size={16} strokeWidth={2} aria-hidden="true" />
                  </span>
                </button>
                <button
                  className="attachment-remove"
                  title="移除图片"
                  aria-label="移除图片"
                  onClick={() =>
                    setAttachments((current) => current.filter((_, i) => i !== index))
                  }
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="10"
                    height="10"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
        {composerSlashQuery !== null &&
          (() => {
            const matches = availableSkills.filter((skill) =>
              skill.name.startsWith(composerSlashQuery),
            );
            if (matches.length === 0) {
              return null;
            }
            return (
              <div className="skill-command-menu" role="listbox" aria-label="手动加载技能">
                <div className="skill-command-title">手动加载技能</div>
                {matches.map((skill) => (
                  <button
                    key={skill.name}
                    type="button"
                    className="skill-command-item"
                    title={skill.description}
                    onClick={() => {
                      renderComposer([{ type: "text", text: `/${skill.name} ` }]);
                      setComposerSlashQuery(null);
                      const root = composerRef.current;
                      if (root) {
                        root.focus();
                        try {
                          const range = document.createRange();
                          range.selectNodeContents(root);
                          range.collapse(false);
                          const selection = window.getSelection();
                          selection?.removeAllRanges();
                          selection?.addRange(range);
                        } catch {
                          // 忽略选区恢复失败
                        }
                      }
                    }}
                  >
                    <code>/{skill.name}</code>
                    <span>{skill.description}</span>
                  </button>
                ))}
              </div>
            );
          })()}
        <div
          ref={composerRef}
          className="composer-input"
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="输入任务"
          data-empty={composerUi.empty ? "true" : "false"}
          data-placeholder="描述任务，可粘贴或拖入图片；右键文件或选中行可添加为上下文，用 #1 指代第 1 张图"
          spellCheck={false}
          onInput={() => syncComposerFromDom()}
          onPaste={(event) => {
            const files: File[] = [];
            for (const item of Array.from(event.clipboardData.items)) {
              if (item.kind === "file" && item.type.startsWith("image/")) {
                const file = item.getAsFile();
                if (file) {
                  files.push(file);
                }
              }
            }
            if (files.length > 0) {
              event.preventDefault();
              void addFiles(files);
              return;
            }
            const text = event.clipboardData.getData("text/plain");
            if (!text) {
              return;
            }
            event.preventDefault();
            insertComposerPlainText(text);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !composingRef.current &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              submit();
            }
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            syncComposerFromDom();
          }}
        />
        <div className="composer-actions">
          <div className="composer-left">
            <button
              className="icon-button"
              onClick={() => fileInputRef.current?.click()}
              disabled={state.busy || attachments.length >= MAX_ATTACHMENTS}
              title="添加图片（也支持粘贴或拖拽）"
              aria-label="添加图片"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="3" width="18" height="18" rx="3" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <path d="M21 15l-5-5L5 21" />
              </svg>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                void addFiles(files);
              }}
            />
            <button
              className="icon-button"
              onClick={() => setCameraOpen(true)}
              disabled={state.busy || attachments.length >= MAX_ATTACHMENTS}
              title="拍照（摄像头）"
              aria-label="拍照"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                <circle cx="12" cy="13" r="3.5" />
              </svg>
            </button>
            <button
              className="icon-button"
              onClick={exportConversation}
              disabled={state.messages.length === 0}
              title="导出对话为 HTML"
              aria-label="导出对话为 HTML"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 4v11" />
                <path d="M7 11l5 5 5-5" />
                <path d="M5 19h14" />
              </svg>
            </button>
            <button
              className="icon-button"
              onClick={openDetails}
              title="会话详情"
              aria-label="会话详情"
            >
              <Info size={16} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
          <div className="composer-right">
            {balance && (
              <>
                <span
                  className={`composer-balance${balance.available === false ? " unavailable" : ""}`}
                  title={
                    `${balance.source ? `${balance.source} ` : ""}账户余额：` +
                    `${formatBalance(balance)}${balance.available === false ? "（不可用）" : ""}`
                  }
                >
                  余额 {formatBalance(balance)}
                </span>
                {config && <span className="composer-status-sep">·</span>}
              </>
            )}
            {config && (
              <span className="composer-model" title={`当前模型：${configModelLabel(config)}`}>
                {configModelLabel(config)}
              </span>
            )}
            {state.busy && (
              <button
                className="icon-button"
                onClick={() => vscode.postMessage({ type: "abort" })}
                title="停止"
                aria-label="停止"
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="6" width="12" height="12" rx="2" />
                </svg>
              </button>
            )}
            <button
              className="icon-button primary"
              onClick={submit}
              disabled={state.busy || (!composerUi.canSend && attachments.length === 0)}
              title="发送（Enter）"
              aria-label="发送"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 19V5" />
                <path d="M5 12l7-7 7 7" />
              </svg>
            </button>
          </div>
        </div>
      </div>
      {sessionUsageLines && (
        <div className="composer-stats">
          {sessionUsage.turns} 回合
          {sessionUsage.speed !== undefined &&
            ` · 生成速度 ${formatTokenSpeed(sessionUsage.speed)}`}
          {` · ${sessionUsageLines.total} · `}
          <UsageTip text={sessionUsageLines.input} tip={sessionUsageLines.inputTip} />
          {" · "}
          <UsageTip text={sessionUsageLines.output} tip={sessionUsageLines.outputTip} />
        </div>
      )}

      {detailsOpen && (
        <div
          ref={detailsOverlayRef}
          className="details-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="会话详情"
          tabIndex={-1}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setDetailsOpen(false);
            }
          }}
        >
          <div className="details-modal">
            <div className="details-modal-header">
              <span className="details-modal-title">
                <Info size={14} strokeWidth={1.75} aria-hidden="true" />
                会话详情
              </span>
              <button
                type="button"
                className="icon-button"
                onClick={() => setDetailsOpen(false)}
                title="关闭"
                aria-label="关闭"
              >
                <X size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            <div className="details-body">
              {details ? (
                <dl className="details-list">
                  <div className="details-row">
                    <dt>会话 ID</dt>
                    <dd>
                      <code>{details.sessionId}</code>
                    </dd>
                  </div>
                  <div className="details-row">
                    <dt>存储地址</dt>
                    <dd>
                      <code className="details-path">{details.filePath}</code>
                    </dd>
                  </div>
                  {!details.exists && (
                    <div className="details-hint">
                      会话尚未写入磁盘，将在发送首条消息后创建。
                    </div>
                  )}
                </dl>
              ) : (
                <div className="details-loading">加载中…</div>
              )}
            </div>
          </div>
        </div>
      )}

        {cameraOpen && (
          <CameraCapture onCapture={handleCameraCapture} onClose={() => setCameraOpen(false)} />
        )}

        {imagePreview && (
          <ImageLightbox preview={imagePreview} onClose={() => setImagePreview(null)} />
        )}
      </div>
    </ImagePreviewContext.Provider>
  );
}

function HistoryApp() {
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "session_list": {
          setSessions(message.sessions);
          setActiveId(message.activeId);
          setOpenIds(message.openIds);
          setEditingId((current) =>
            current && message.sessions.some((session) => session.id === current) ? current : null,
          );
          setConfirmDeleteId((current) =>
            current && message.sessions.some((session) => session.id === current) ? current : null,
          );
          break;
        }
        case "notice": {
          setNotice({ level: message.level, message: message.message });
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const openSession = (id: string) => {
    vscode.postMessage({ type: "open_session", id });
  };

  const startRename = (session: SessionSummary) => {
    setConfirmDeleteId(null);
    setEditingId(session.id);
    setEditingTitle(session.title);
  };

  const submitRename = (id: string) => {
    const title = editingTitle.trim();
    if (!title) {
      return;
    }
    vscode.postMessage({ type: "rename_session", id, title });
    setEditingId(null);
    setEditingTitle("");
  };

  const cancelRename = () => {
    setEditingId(null);
    setEditingTitle("");
  };

  const requestDelete = (id: string) => {
    setEditingId(null);
    setEditingTitle("");
    setConfirmDeleteId(id);
  };

  const confirmDelete = (id: string) => {
    vscode.postMessage({ type: "delete_session", id });
    setConfirmDeleteId(null);
  };

  return (
    <div className="agent-root">
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <SessionHistoryPanel
        sessions={sessions}
        activeId={activeId}
        openIds={openIds}
        busy={false}
        editingId={editingId}
        editingTitle={editingTitle}
        confirmDeleteId={confirmDeleteId}
        onLoad={openSession}
        onStartRename={startRename}
        onEditingTitleChange={setEditingTitle}
        onSubmitRename={submitRename}
        onCancelRename={cancelRename}
        onRequestDelete={requestDelete}
        onConfirmDelete={confirmDelete}
        onCancelDelete={() => setConfirmDeleteId(null)}
      />
    </div>
  );
}

function SettingsApp() {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [draft, setDraft] = useState<DraftConfig>({
    provider: "mock",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKey: "",
    searchProvider: "deepseek",
    searchApiKey: "",
    supportsVision: true,
    contextWindow: String(DEFAULT_CONTEXT_WINDOW),
  });

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "init": {
          setConfig(message.config);
          break;
        }
        case "config_saved": {
          setConfig(message.config);
          setNotice({ level: "info", message: "设置已保存" });
          break;
        }
        case "notice": {
          setNotice({ level: message.level, message: message.message });
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => window.removeEventListener("message", handler);
  }, []);

  useEffect(() => {
    const base = config ?? {
      provider: "mock" as AgentProvider,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      hasApiKey: false,
      searchProvider: "deepseek" as SearchProviderId,
      hasSearchApiKey: false,
      supportsVision: true,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
    };
    setDraft({
      provider: base.provider,
      baseUrl: base.baseUrl,
      model: base.model,
      apiKey: "",
      searchProvider: base.searchProvider,
      searchApiKey: "",
      supportsVision: base.supportsVision,
      contextWindow: String(base.contextWindow),
    });
  }, [config]);

  const saveSettings = () => {
    const parsedContextWindow = Number(draft.contextWindow);
    vscode.postMessage({
      type: "save_config",
      config: {
        provider: draft.provider,
        baseUrl: draft.baseUrl,
        model: draft.model,
        apiKey: draft.apiKey.trim() || undefined,
        searchProvider: draft.searchProvider,
        searchApiKey: draft.searchApiKey.trim() || undefined,
        supportsVision: draft.supportsVision,
        contextWindow:
          Number.isFinite(parsedContextWindow) && parsedContextWindow > 0
            ? Math.round(parsedContextWindow)
            : undefined,
      },
    });
  };

  return (
    <div className="agent-root">
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <SettingsPanel
        draft={draft}
        config={config}
        onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
        onSave={saveSettings}
      />
    </div>
  );
}

const MCP_STATUS_LABEL: Record<McpServerStatus, string> = {
  disabled: "已禁用",
  connecting: "连接中",
  connected: "已连接",
  error: "错误",
};

const SKILL_SOURCE_LABEL: Record<string, string> = {
  builtin: "内置",
  user: "用户",
  project: "项目",
};

function CapabilitiesApp() {
  const [snapshot, setSnapshot] = useState<CapabilitiesSnapshot | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [configDraft, setConfigDraft] = useState("");
  const [skillContent, setSkillContent] = useState<SkillContentResult | null>(null);
  const configDirtyRef = useRef(false);

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "capabilities_snapshot": {
          setSnapshot(message.snapshot);
          if (!configDirtyRef.current) {
            setConfigDraft(message.snapshot.mcpConfigJson);
          }
          break;
        }
        case "skill_content": {
          setSkillContent(message.result);
          break;
        }
        case "notice": {
          setNotice({ level: message.level, message: message.message });
          if (message.level === "info" && message.message.startsWith("MCP 配置已保存")) {
            configDirtyRef.current = false;
          }
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const saveMcpConfig = () => {
    vscode.postMessage({ type: "save_mcp_config", configJson: configDraft });
  };

  return (
    <div className="agent-root">
      <NoticeBanner notice={notice} onClose={() => setNotice(null)} />
      <div className="settings-panel capabilities-panel">
        <div className="settings-title">能力管理</div>
        {!snapshot ? (
          <div className="settings-hint">正在加载…</div>
        ) : (
          <>
            {snapshot.browser && (
              <div className="capability-section">
                <div className="capability-section-head">
                  <span className="capability-section-title">浏览器控制</span>
                  <span className="capability-badge">内置工具</span>
                </div>
                <div className="capability-card">
                  <div className="capability-row">
                    <div className="capability-name">
                      <span>无头浏览器</span>
                      <span
                        className={`capability-badge ${
                          snapshot.browser.enabled
                            ? snapshot.browser.available
                              ? "status-connected"
                              : "status-error"
                            : ""
                        }`}
                      >
                        {snapshot.browser.enabled
                          ? snapshot.browser.available
                            ? "可用"
                            : "不可用"
                          : "未启用"}
                      </span>
                    </div>
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={snapshot.browser.enabled}
                        onChange={(event) =>
                          vscode.postMessage({
                            type: "set_browser_enabled",
                            enabled: event.target.checked,
                          })
                        }
                      />
                      <span>启用</span>
                    </label>
                  </div>
                  <div className="capability-desc">
                    使用 playwright-core 驱动本机无头浏览器，提供 browser_* 工具，并在编辑器“浏览器”标签页实时投射操作画面；交互类操作在会话内首次调用时审批一次。
                  </div>
                  {snapshot.browser.available ? (
                    <div className="capability-hook">
                      已检测到：{snapshot.browser.browserName ?? "系统浏览器"}
                      {snapshot.browser.executablePath
                        ? ` · ${snapshot.browser.executablePath}`
                        : ""}
                      {snapshot.browser.activeSessions > 0
                        ? ` · 运行中会话 ${snapshot.browser.activeSessions} 个`
                        : ""}
                    </div>
                  ) : (
                    <div className="capability-error">
                      {snapshot.browser.error ?? "未检测到可用的系统浏览器"}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="capability-section">
              <div className="capability-section-head">
                <span className="capability-section-title">MCP 服务器</span>
                <button
                  className="btn secondary"
                  onClick={() => vscode.postMessage({ type: "refresh_mcp" })}
                >
                  刷新连接
                </button>
              </div>
              {snapshot.mcpServers.map((server) => (
                <div className="capability-card" key={server.name}>
                  <div className="capability-row">
                    <div className="capability-name">
                      <span>{server.name}</span>
                      {server.builtin && <span className="capability-badge">内置</span>}
                      <span className={`capability-badge status-${server.status}`}>
                        {MCP_STATUS_LABEL[server.status]}
                      </span>
                    </div>
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={server.enabled}
                        onChange={(event) =>
                          vscode.postMessage({
                            type: "set_mcp_enabled",
                            name: server.name,
                            enabled: event.target.checked,
                          })
                        }
                      />
                      <span>启用</span>
                    </label>
                  </div>
                  {server.description && (
                    <div className="capability-desc">{server.description}</div>
                  )}
                  {server.error && <div className="capability-error">{server.error}</div>}
                  {server.tools.length > 0 && (
                    <div className="capability-tools">
                      {server.tools.map((tool) => (
                        <div className="capability-tool" key={tool.name}>
                          <div className="capability-tool-head">
                            <code>{tool.name}</code>
                            {tool.readOnly && <span className="capability-badge">只读</span>}
                          </div>
                          <div className="capability-tool-desc">{tool.description}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              <div className="capability-subtitle">自定义 MCP 配置（JSON，stdio）</div>
              <textarea
                className="capability-textarea"
                rows={8}
                spellCheck={false}
                value={configDraft}
                onChange={(event) => {
                  configDirtyRef.current = true;
                  setConfigDraft(event.target.value);
                }}
              />
              <div className="settings-actions">
                <button className="btn primary" onClick={saveMcpConfig}>
                  保存并重连
                </button>
              </div>
              <div className="settings-hint">
                格式示例：{"{\"my-server\": {\"command\": \"node\", \"args\": [\"server.js\"], \"env\": {}}}"}。
                外部 MCP 服务器工具默认需要审批；内置 websearch 启用时会隐藏内置 web_search 工具。
              </div>
            </div>

            <div className="capability-section">
              <div className="capability-section-head">
                <span className="capability-section-title">Skills</span>
                <button
                  className="btn secondary"
                  onClick={() => vscode.postMessage({ type: "refresh_skills" })}
                >
                  重新扫描
                </button>
              </div>
              {snapshot.skills.length === 0 && (
                <div className="settings-hint">尚未发现技能。可放入内置或用户技能目录。</div>
              )}
              {snapshot.skills.map((skill) => (
                <div className="capability-card" key={`${skill.source}:${skill.name}`}>
                  <div className="capability-row">
                    <div className="capability-name">
                      <span>{skill.name}</span>
                      <span className="capability-badge">
                        {SKILL_SOURCE_LABEL[skill.source] ?? skill.source}
                      </span>
                      {!skill.platformSupported && (
                        <span className="capability-badge">不适用当前平台</span>
                      )}
                    </div>
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={skill.enabled}
                        disabled={Boolean(skill.error) || !skill.platformSupported}
                        onChange={(event) =>
                          vscode.postMessage({
                            type: "set_skill_enabled",
                            name: skill.name,
                            enabled: event.target.checked,
                          })
                        }
                      />
                      <span>启用</span>
                    </label>
                  </div>
                  {skill.description && <div className="capability-desc">{skill.description}</div>}
                  {skill.error && <div className="capability-error">{skill.error}</div>}
                  {skill.promptHook && (
                    <div className="capability-hook">触发钩子：{skill.promptHook}</div>
                  )}
                  {skill.files.length > 0 && (
                    <div className="capability-files">
                      附带文件：{skill.files.join("、")}
                    </div>
                  )}
                  {!skill.error && (
                    <div className="capability-card-actions">
                      <button
                        className="btn secondary"
                        onClick={() => vscode.postMessage({ type: "read_skill", name: skill.name })}
                      >
                        查看内容
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {skillContent && (
                <div className="capability-card">
                  <div className="capability-row">
                    <div className="capability-name">
                      <span>{skillContent.name}</span>
                    </div>
                    <button className="btn secondary" onClick={() => setSkillContent(null)}>
                      关闭
                    </button>
                  </div>
                  <pre className="capability-skill-content">{skillContent.content}</pre>
                </div>
              )}
              <div className="settings-hint">
                技能目录：{snapshot.skillDirs.join("；")}。项目级技能需手动启用表示确认。
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function App({ mode }: { mode: ViewKind }) {
  if (mode === "history") {
    return <HistoryApp />;
  }
  if (mode === "settings") {
    return <SettingsApp />;
  }
  if (mode === "capabilities") {
    return <CapabilitiesApp />;
  }
  return <SessionApp />;
}
