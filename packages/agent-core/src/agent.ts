import type { ContextStats } from "./context/index.ts";
import type { ModelClient } from "./llm/types.ts";
import { Session, UserInput, type SessionOptions, type Step } from "./session/index.ts";
import type { AgentEvent, AgentHost, ChatMessage, ImageAttachment } from "./types.ts";

/** 创建会话的参数，与 SessionOptions 相同（保留旧名字供调用方使用） */
export type AgentSessionOptions = SessionOptions;

export interface SendParams {
  host: AgentHost;
  model: ModelClient;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  /** step 关闭时回调（内容与时间戳已定稿，可供持久化或统计） */
  onStepClosed?: (step: Step) => void;
}

/**
 * 会话门面：对外保持 AgentSession 的既有 API，内部把状态与循环委托给 Session / Turn / Step。
 * 新增逻辑优先落到 session/ 目录的领域对象上，这里只做转发。
 */
export class AgentSession {
  private readonly session: Session;

  constructor(options: AgentSessionOptions) {
    this.session = new Session(options);
  }

  /** 会话权威历史（模型上下文来源） */
  get messages(): ChatMessage[] {
    return this.session.messages;
  }

  /** 按当前配置的模型能力决定请求中是否携带图片 */
  setSupportsVision(enabled: boolean): void {
    this.session.setSupportsVision(enabled);
  }

  /** 模型配置变化时同步上下文预算窗口 */
  setContextWindow(tokens: number): void {
    this.session.setContextWindow(tokens);
  }

  /** 模型配置变化时同步输出预留 tokens；未配置时回退默认值 */
  setMaxOutputTokens(tokens: number | undefined): void {
    this.session.setMaxOutputTokens(tokens);
  }

  reset(): void {
    this.session.reset();
  }

  /** 估算当前完整历史在当前模型配置下的上下文占用；只做投影，不修改会话历史 */
  getContextStats(): ContextStats {
    return this.session.getContextStats();
  }

  /** 用持久化的历史消息恢复会话上下文；系统提示词始终使用当前生成版本并放在首位 */
  hydrate(history: ChatMessage[]): void {
    this.session.hydrate(history);
  }

  /** 外部能力或运行环境变化时同步系统提示词 */
  setSystemPrompt(prompt: string): void {
    this.session.setSystemPrompt(prompt);
  }

  /** 执行一个回合：写入用户输入，由 Turn 驱动模型循环直到完成、中止或出错 */
  async send(
    userInput: string,
    params: SendParams,
    images?: ImageAttachment[],
  ): Promise<void> {
    const turn = this.session.beginTurn(new UserInput(userInput, images ?? []));
    await turn.run(params);
  }
}
