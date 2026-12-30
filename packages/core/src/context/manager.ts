import type { ChatMessage } from "../shared/messages.ts";
import type { ToolSpec } from "../shared/model.ts";
import { applyImageGovernance, DEFAULT_MAX_CONTEXT_IMAGES } from "./images.ts";
import { estimateMessageTokens, estimateMessagesTokens, estimateToolSpecsTokens } from "./tokens.ts";
import {
  isOmittedToolResult,
  omitToolResultContent,
  truncateToolResult,
} from "./tool-results.ts";

/** 默认模型上下文窗口（tokens） */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
/** 为模型本轮输出预留的 tokens 上限 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
/** 单条工具结果在触发治理时的截断上限 */
export const DEFAULT_MAX_TOOL_RESULT_TOKENS = 8_000;
/** 清理旧工具结果时保留完整内容的最近条数 */
export const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 4;

const DEFAULT_SAFETY_MARGIN_RATIO = 0.05;
const MIN_SAFETY_MARGIN_TOKENS = 512;
const MIN_CONTEXT_WINDOW = 1024;
const MAX_CONTEXT_WINDOW = 2_000_000;
const MIN_CALIBRATION = 0.5;
const MAX_CALIBRATION = 2;
const MIN_CALIBRATION_SAMPLE_TOKENS = 512;

export interface ContextManagerOptions {
  /** 模型上下文窗口大小（tokens） */
  contextWindow?: number;
  /** 为模型输出预留的 tokens，默认 8192，且最多占窗口的 25% */
  maxOutputTokens?: number;
  /** 额外安全余量；不传时默认取窗口的 5%（至少 512） */
  safetyMarginTokens?: number;
  supportsVision?: boolean;
  maxContextImages?: number;
  /** 触发治理时单条工具结果的截断上限，默认 8000 tokens */
  maxToolResultTokens?: number;
  /** 清理旧工具结果时保留完整内容的最近条数，默认 4 */
  keepRecentToolResults?: number;
}

export interface ContextStats {
  /** 当前生效的模型上下文窗口大小（tokens） */
  contextWindow: number;
  /** 本次请求可用的输入 token 预算 */
  inputBudgetTokens: number;
  /** 估算的最终请求输入 tokens（已应用校准系数，含工具定义） */
  estimatedTokens: number;
  /** 未应用校准系数的原始估算值 */
  rawEstimatedTokens: number;
  /** 会话完整历史的消息条数 */
  totalMessages: number;
  /** 实际发送给模型的消息条数 */
  requestMessages: number;
  /** 因上下文预算被整体省略的较早回合数 */
  droppedTurns: number;
  /** 因上下文预算被整体省略的较早消息条数 */
  droppedMessages: number;
  /** 被截断或替换为占位的工具结果条数（仅统计最终请求中的消息） */
  prunedToolResults: number;
  /** 被省略的图片张数（仅统计最终请求中的消息） */
  omittedImages: number;
  /** 估算 token 与真实 usage 的校准系数 */
  calibration: number;
  /** 完成全部治理后仍超出预算 */
  overBudget: boolean;
}

export interface ContextBuildResult {
  /** 发送给模型的消息快照，不修改会话完整历史 */
  messages: ChatMessage[];
  stats: ContextStats;
}

function toPositiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : fallback;
}

function isTurnStart(message: ChatMessage): boolean {
  return message.role === "user" && message.synthetic !== "tool_image";
}

interface ConversationGroups {
  systemMessages: ChatMessage[];
  groups: Array<{ start: number; end: number }>;
}

/** 按用户回合切分消息：系统消息单独保留，用户消息（排除工具图片合成消息）开启新回合 */
function splitConversation(messages: readonly ChatMessage[]): ConversationGroups {
  let conversationStart = 0;
  while (conversationStart < messages.length && messages[conversationStart]!.role === "system") {
    conversationStart += 1;
  }
  const systemMessages = messages.slice(0, conversationStart);
  if (conversationStart >= messages.length) {
    return { systemMessages, groups: [] };
  }
  const boundaries: number[] = [conversationStart];
  for (let i = conversationStart + 1; i < messages.length; i += 1) {
    if (isTurnStart(messages[i]!)) {
      boundaries.push(i);
    }
  }
  const groups = boundaries.map((start, index) => ({
    start,
    end: boundaries[index + 1] ?? messages.length,
  }));
  return { systemMessages, groups };
}

function buildOmissionNotice(
  droppedTurns: number,
  droppedMessages: number,
  droppedTokens: number,
): ChatMessage {
  return {
    role: "user",
    content:
      `[上下文已省略：为适配当前模型的上下文窗口，较早的 ${droppedTurns} 个回合` +
      `（${droppedMessages} 条消息，约 ${Math.ceil(droppedTokens)} tokens）未发送。` +
      "若任务需要，请重新读取文件或调用工具获取信息。]",
  };
}

/**
 * 上下文管理器：把完整会话历史投影为满足模型上下文预算的请求消息。
 *
 * 原则：
 * 1. 会话 `messages` 是唯一权威历史，只读不改；裁剪仅作用于请求快照，UI 与持久化不受影响。
 * 2. 预算 = 上下文窗口 - 输出预留 - 安全余量，按需逐级治理，避免无谓裁剪：
 *    图片治理 → 超长工具结果截断 → 清理较早工具结果 → 按完整回合省略最早历史 → 最新回合内最后兜底。
 * 3. 工具协议完整性优先：工具消息只替换内容不改 toolCallId / toolName，历史只按完整回合丢弃。
 * 4. 使用模型返回的真实 promptTokens 校准估算比例，让预算判断更接近提供商 tokenizer。
 */
export class ContextManager {
  private contextWindow = DEFAULT_CONTEXT_WINDOW;
  private maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS;
  private safetyMarginTokens?: number;
  private supportsVision = true;
  private maxContextImages = DEFAULT_MAX_CONTEXT_IMAGES;
  private maxToolResultTokens = DEFAULT_MAX_TOOL_RESULT_TOKENS;
  private keepRecentToolResults = DEFAULT_KEEP_RECENT_TOOL_RESULTS;
  private calibration = 1;

  constructor(options: ContextManagerOptions = {}) {
    this.setContextWindow(options.contextWindow ?? DEFAULT_CONTEXT_WINDOW);
    this.maxOutputTokens = toPositiveInt(options.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS);
    if (options.safetyMarginTokens !== undefined && Number.isFinite(options.safetyMarginTokens)) {
      this.safetyMarginTokens = Math.max(0, Math.round(options.safetyMarginTokens));
    }
    this.supportsVision = options.supportsVision ?? true;
    this.maxContextImages = Math.max(
      0,
      Math.floor(options.maxContextImages ?? DEFAULT_MAX_CONTEXT_IMAGES),
    );
    this.maxToolResultTokens = toPositiveInt(
      options.maxToolResultTokens,
      DEFAULT_MAX_TOOL_RESULT_TOKENS,
    );
    this.keepRecentToolResults = Math.max(
      0,
      Math.floor(options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS),
    );
  }

  setSupportsVision(enabled: boolean): void {
    this.supportsVision = enabled;
  }

  setContextWindow(tokens: number): void {
    const normalized = toPositiveInt(tokens, DEFAULT_CONTEXT_WINDOW);
    this.contextWindow = Math.min(MAX_CONTEXT_WINDOW, Math.max(MIN_CONTEXT_WINDOW, normalized));
  }

  /** 同步为模型输出预留的 tokens；未配置或非法值回退默认值，实际预算仍受窗口 25% 上限约束 */
  setMaxOutputTokens(tokens: number | undefined): void {
    this.maxOutputTokens = toPositiveInt(tokens, DEFAULT_MAX_OUTPUT_TOKENS);
  }

  /** 根据真实请求用量校准 token 估算比例；小样本或异常值直接忽略 */
  recordUsage(promptTokens: number, rawEstimatedTokens: number): void {
    if (!Number.isFinite(promptTokens) || promptTokens <= 0) {
      return;
    }
    if (!Number.isFinite(rawEstimatedTokens) || rawEstimatedTokens < MIN_CALIBRATION_SAMPLE_TOKENS) {
      return;
    }
    const ratio = promptTokens / rawEstimatedTokens;
    if (!Number.isFinite(ratio) || ratio <= 0) {
      return;
    }
    this.calibration = Math.min(MAX_CALIBRATION, Math.max(MIN_CALIBRATION, ratio));
  }

  getInputBudgetTokens(): number {
    const outputReserve = Math.min(this.maxOutputTokens, Math.floor(this.contextWindow * 0.25));
    const safetyMargin =
      this.safetyMarginTokens ??
      Math.max(MIN_SAFETY_MARGIN_TOKENS, Math.floor(this.contextWindow * DEFAULT_SAFETY_MARGIN_RATIO));
    return Math.max(0, this.contextWindow - outputReserve - safetyMargin);
  }

  buildRequest(
    messages: readonly ChatMessage[],
    tools: readonly ToolSpec[] = [],
  ): ContextBuildResult {
    const inputBudgetTokens = this.getInputBudgetTokens();
    const calibration = this.calibration;
    const toolTokensRaw = estimateToolSpecsTokens(tools);
    const rawTokens = (list: readonly ChatMessage[]): number =>
      estimateMessagesTokens(list) + toolTokensRaw;
    const calibrated = (raw: number): number => raw * calibration;
    const isOver = (list: readonly ChatMessage[]): boolean =>
      calibrated(rawTokens(list)) > inputBudgetTokens;

    const prunedMessages = new WeakSet<ChatMessage>();
    let droppedTurns = 0;
    let droppedMessages = 0;

    const imageResult = applyImageGovernance(messages, {
      supportsVision: this.supportsVision,
      maxContextImages: this.maxContextImages,
    });
    let projected = imageResult.messages;

    const finish = (): ContextBuildResult => {
      const finalSet = new Set(projected);
      let omittedImages = 0;
      for (const [message, count] of imageResult.omittedImagesByMessage) {
        if (finalSet.has(message)) {
          omittedImages += count;
        }
      }
      const rawEstimatedTokens = rawTokens(projected);
      const estimatedTokens = Math.ceil(calibrated(rawEstimatedTokens));
      return {
        messages: projected,
        stats: {
          contextWindow: this.contextWindow,
          inputBudgetTokens,
          estimatedTokens,
          rawEstimatedTokens: Math.ceil(rawEstimatedTokens),
          totalMessages: messages.length,
          requestMessages: projected.length,
          droppedTurns,
          droppedMessages,
          prunedToolResults: projected.filter((message) => prunedMessages.has(message)).length,
          omittedImages,
          calibration,
          overBudget: estimatedTokens > inputBudgetTokens,
        },
      };
    };

    if (!isOver(projected)) {
      return finish();
    }

    // 第 1 级：截断单条超长工具结果（保留开头与结尾）
    for (let i = 0; i < projected.length; i += 1) {
      const message = projected[i]!;
      if (message.role !== "tool") {
        continue;
      }
      const result = truncateToolResult(message, this.maxToolResultTokens);
      if (result.changed) {
        projected[i] = result.message;
        prunedMessages.add(result.message);
      }
    }
    if (!isOver(projected)) {
      return finish();
    }

    // 第 2 级：从最旧开始，把较早回合中超出最近 K 条的工具结果替换为省略占位；
    // 当前最新回合的工具结果尽量保留，留到后续级别兜底
    const toolIndices: number[] = [];
    projected.forEach((message, index) => {
      if (message.role === "tool" && !isOmittedToolResult(message)) {
        toolIndices.push(index);
      }
    });
    const { groups: currentGroups } = splitConversation(projected);
    const latestTurnStart = currentGroups.at(-1)?.start ?? projected.length;
    const clearCandidates = toolIndices
      .slice(0, Math.max(0, toolIndices.length - this.keepRecentToolResults))
      .filter((index) => index < latestTurnStart);
    for (const index of clearCandidates) {
      const next = omitToolResultContent(projected[index]!);
      projected[index] = next;
      prunedMessages.add(next);
      if (!isOver(projected)) {
        return finish();
      }
    }

    // 第 3 级：按完整回合省略最早历史，保留最近一个回合不被丢弃
    if (isOver(projected)) {
      const { systemMessages, groups } = splitConversation(projected);
      if (groups.length > 1) {
        const base = projected;
        const conversationStart = groups[0]!.start;
        let trimmed = base;
        let appliedTurns = 0;
        let appliedMessages = 0;
        for (let dropTurns = 1; dropTurns < groups.length; dropTurns += 1) {
          const keepStart = groups[dropTurns]!.start;
          const dropped = base.slice(conversationStart, keepStart);
          const notice = buildOmissionNotice(
            dropTurns,
            dropped.length,
            calibrated(estimateMessagesTokens(dropped)),
          );
          trimmed = [...systemMessages, notice, ...base.slice(keepStart)];
          appliedTurns = dropTurns;
          appliedMessages = dropped.length;
          if (!isOver(trimmed)) {
            break;
          }
        }
        projected = trimmed;
        droppedTurns = appliedTurns;
        droppedMessages = appliedMessages;
      }
    }
    if (!isOver(projected)) {
      return finish();
    }

    // 第 4 级：只剩最新回合仍超预算时，继续清理其中的工具结果，至少保留最新一条
    for (;;) {
      const remaining = projected
        .map((message, index) => ({ message, index }))
        .filter(({ message }) => message.role === "tool" && !isOmittedToolResult(message));
      if (remaining.length <= 1) {
        break;
      }
      const oldest = remaining[0]!;
      const next = omitToolResultContent(oldest.message);
      projected[oldest.index] = next;
      prunedMessages.add(next);
      if (!isOver(projected)) {
        return finish();
      }
    }

    // 第 5 级：最后兜底，把最新一条工具结果截断到剩余预算内
    if (isOver(projected)) {
      const remaining = projected
        .map((message, index) => ({ message, index }))
        .filter(({ message }) => message.role === "tool" && !isOmittedToolResult(message));
      const latest = remaining.at(-1);
      if (latest) {
        const otherRawTokens = rawTokens(projected) - estimateMessageTokens(latest.message);
        const targetRawTokens = Math.floor(inputBudgetTokens / calibration);
        const remainingRawTokens = targetRawTokens - otherRawTokens;
        if (remainingRawTokens > 0) {
          const result = truncateToolResult(
            latest.message,
            Math.max(1, Math.floor(remainingRawTokens) - 8),
          );
          if (result.changed) {
            projected[latest.index] = result.message;
            prunedMessages.add(result.message);
          }
        }
      }
    }

    return finish();
  }
}
