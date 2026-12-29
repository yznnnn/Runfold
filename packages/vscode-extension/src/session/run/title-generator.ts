import type { AgentConfig } from "@runfold/agent-core";
import { createModelClient } from "@runfold/llm";
import type { SessionStore } from "@runfold/storage";

const TITLE_TIMEOUT_MS = 15000;
const TITLE_SYSTEM_PROMPT =
  "你是会话标题生成器。请根据用户的第一条消息生成一个简洁的会话标题，只输出标题本身，不要引号、句号或解释，不超过 20 个汉字或 10 个英文单词，使用与用户消息相同的语言。";

export interface TitleGeneratorOptions {
  sessionStore: Pick<SessionStore, "applyGeneratedTitle">;
  log(message: string): void;
  onTitleApplied(): void;
  /** SIWC 动态令牌回调；配置为 ChatGPT 订阅来源时使用 */
  siwcTokenProvider?: () => Promise<string>;
  /** 可选：经代理转发的 fetch 实现 */
  modelFetch?: typeof fetch;
  createModelClient?: typeof createModelClient;
}

/** 新会话标题生成：异步调用当前模型生成简洁标题，失败或超时保留首条消息摘要 */
export class TitleGenerator {
  constructor(private readonly options: TitleGeneratorOptions) {}

  async generate(
    sessionId: string,
    fallbackTitle: string,
    input: string,
    config: AgentConfig,
    apiKey: string | undefined,
  ): Promise<void> {
    const promptInput = input.trim();
    if (config.provider === "mock" || !promptInput) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
    try {
      const modelFactory = this.options.createModelClient ?? createModelClient;
      const model = modelFactory(
        { ...config, searchProvider: "off" },
        {
          ...(apiKey ? { apiKey } : {}),
          ...(this.options.siwcTokenProvider
            ? { tokenProvider: this.options.siwcTokenProvider }
            : {}),
          ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
        },
      );
      const response = await model.complete(
        [
          { role: "system", content: TITLE_SYSTEM_PROMPT },
          { role: "user", content: promptInput.slice(0, 2000) },
        ],
        [],
        { signal: controller.signal },
      );
      if (!response.text.trim()) {
        this.options.log(
          `[title] session=${sessionId} 模型未返回标题内容，保留默认标题`,
        );
        return;
      }
      const applied = await this.options.sessionStore.applyGeneratedTitle(
        sessionId,
        fallbackTitle,
        response.text,
      );
      if (applied) {
        this.options.log(
          `[title] session=${sessionId} 已用当前模型生成标题：${applied}`,
        );
        this.options.onTitleApplied();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.log(
        `[title] session=${sessionId} 生成会话标题失败，保留默认标题：${message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
