import {
  ContextManager,
  DEFAULT_MAX_CONTEXT_IMAGES,
  type ContextBuildResult,
  type ContextStats,
} from "../context/index.ts";
import { DEFAULT_SYSTEM_PROMPT } from "../system-prompt.ts";
import type { ToolRegistry } from "../tool-registry.ts";
import type { ChatMessage, ToolSpec } from "../types.ts";
import { Turn } from "./turn.ts";
import type { UserInput } from "./user-input.ts";

let sessionSequence = 0;

export interface SessionOptions {
  /** 会话标识；缺省生成占位 id，运行层通常传入持久化的 sessionId */
  id?: string;
  toolRegistry: ToolRegistry;
  systemPrompt?: string;
  /** 当前模型是否支持图片输入，默认 true；关闭时请求中图片会被替换为文本占位 */
  supportsVision?: boolean;
  /** 回传给模型的历史图片上限，默认 4 张 */
  maxContextImages?: number;
  /** 模型上下文窗口大小（tokens），默认 128000，用于上下文预算与历史裁剪 */
  contextWindow?: number;
  /** 为模型输出预留的 tokens，默认 8192 */
  maxOutputTokens?: number;
}

/**
 * 会话：持有系统提示词、可用工具、权威消息历史与上下文预算配置。
 * 会话本身不驱动模型循环——一次用户提交由 `beginTurn()` 创建的 Turn 执行。
 */
export class Session {
  readonly id: string;
  readonly toolRegistry: ToolRegistry;
  readonly turns: Turn[] = [];
  private systemPrompt: string;
  private readonly history: ChatMessage[] = [];
  private readonly contextManager: ContextManager;

  constructor(options: SessionOptions) {
    this.id = options.id ?? `session-${++sessionSequence}`;
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.toolRegistry = options.toolRegistry;
    this.contextManager = new ContextManager({
      ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
      ...(options.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.maxOutputTokens }
        : {}),
      supportsVision: options.supportsVision ?? true,
      maxContextImages: options.maxContextImages ?? DEFAULT_MAX_CONTEXT_IMAGES,
    });
    this.reset();
  }

  /** 会话权威历史：模型上下文的唯一来源，也是回放之外唯一的内存真相 */
  get messages(): ChatMessage[] {
    return this.history;
  }

  get historyLength(): number {
    return this.history.length;
  }

  /** 清空回合与历史，只保留当前系统提示词 */
  reset(): void {
    this.history.length = 0;
    this.history.push({ role: "system", content: this.systemPrompt });
    this.turns.length = 0;
  }

  /** 用持久化的历史消息恢复会话上下文；系统提示词始终使用当前生成版本并放在首位 */
  hydrate(history: ChatMessage[]): void {
    this.history.length = 0;
    this.history.push({ role: "system", content: this.systemPrompt });
    for (const message of history) {
      if (message.role === "system") {
        continue;
      }
      this.history.push({
        ...message,
        ...(message.images && message.images.length > 0
          ? { images: [...message.images] }
          : {}),
        ...(message.toolCalls && message.toolCalls.length > 0
          ? { toolCalls: [...message.toolCalls] }
          : {}),
      });
    }
    this.turns.length = 0;
  }

  /** 外部能力或运行环境变化时同步系统提示词 */
  setSystemPrompt(prompt: string): void {
    this.systemPrompt = prompt;
    const first = this.history[0];
    if (first?.role === "system") {
      first.content = prompt;
    } else {
      this.history.unshift({ role: "system", content: prompt });
    }
  }

  /** 按当前配置的模型能力决定请求中是否携带图片 */
  setSupportsVision(enabled: boolean): void {
    this.contextManager.setSupportsVision(enabled);
  }

  /** 模型配置变化时同步上下文预算窗口 */
  setContextWindow(tokens: number): void {
    this.contextManager.setContextWindow(tokens);
  }

  /** 模型配置变化时同步输出预留 tokens；未配置时回退默认值 */
  setMaxOutputTokens(tokens: number | undefined): void {
    this.contextManager.setMaxOutputTokens(tokens);
  }

  /** 当前可用工具的定义快照 */
  toolSpecs(): ToolSpec[] {
    return this.toolRegistry.list().map((tool) => tool.spec);
  }

  /** 把完整历史投影为模型请求；只做投影，不修改会话历史 */
  buildRequest(specs: readonly ToolSpec[] = this.toolSpecs()): ContextBuildResult {
    return this.contextManager.buildRequest(this.history, specs);
  }

  /** 估算当前完整历史在当前模型配置下的上下文占用 */
  getContextStats(): ContextStats {
    return this.buildRequest().stats;
  }

  /** 根据模型返回的真实 promptTokens 校准 token 估算比例 */
  recordUsage(promptTokens: number, rawEstimatedTokens: number): void {
    this.contextManager.recordUsage(promptTokens, rawEstimatedTokens);
  }

  /** 唯一的消息写入口，由 Turn / Step 调用 */
  appendMessages(...messages: ChatMessage[]): void {
    this.history.push(...messages);
  }

  /** 丢弃末尾消息到指定长度，用于回滚未完成的 step */
  truncateMessages(length: number): void {
    this.history.length = length;
  }

  /** 开启一个新回合；输入由返回的 Turn 写入历史并驱动执行 */
  beginTurn(input: UserInput): Turn {
    const turn = new Turn(this, `turn-${this.turns.length + 1}`, input);
    this.turns.push(turn);
    return turn;
  }
}
