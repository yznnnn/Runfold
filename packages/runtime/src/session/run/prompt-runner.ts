import {
  buildUserPromptWithContext,
  formatContextLabel,
  normalizeContexts,
  UserInput,
  type AgentConfig,
  type AgentEvent,
  type AgentHost,
  type Capability,
  type ChatContextItem,
  type ImageAttachment,
  type Step,
} from "@runfold/core";
import { createModelClient } from "@runfold/llm";
import type { ContextUsageInfo } from "@runfold/protocol";
import type { SessionStore } from "@runfold/storage";
import type { ConfigStore } from "../../config-store";
import { readContextUsage, type SessionRuntime } from "../runtime/session-runtime";
import { resolveMaxOutputTokens } from "../runtime/context-budget";
import { expandSkillCommand, type SkillCommandSource } from "./skill-command";
import { TitleGenerator } from "./title-generator";
import { TurnRecorder } from "./turn-recorder";

function modelDisplayName(config: AgentConfig): string {
  return config.provider === "mock" ? "Mock 模型" : config.model || "(未设置模型)";
}

export interface PromptHostContext {
  runtime: SessionRuntime;
  config: AgentConfig;
  apiKey?: string;
}

/** 提交被拒绝时回给界面的回执：带回原始输入，供界面撤销乐观消息并恢复草稿 */
export interface PromptRejection {
  requestId: string;
  reason: string;
  text: string;
  images?: ImageAttachment[];
  contexts?: ChatContextItem[];
}

export interface PromptRunnerOptions {
  ensureInitialized(): Promise<void>;
  configStore: Pick<ConfigStore, "load">;
  sessionStore: Pick<
    SessionStore,
    "appendUser" | "appendStep" | "appendTurnEnd" | "applyGeneratedTitle"
  >;
  skillManager: SkillCommandSource;
  log(message: string): void;
  emitAgentEvent(runtime: SessionRuntime, event: AgentEvent): void;
  notify(runtime: SessionRuntime, level: "info" | "error", message: string): void;
  /** 提交被拒绝时的回执出口（如上一轮仍在收尾）；未提供时退化为普通通知 */
  rejectPrompt?(runtime: SessionRuntime, rejection: PromptRejection): void;
  emitContextUsage(runtime: SessionRuntime, usage: ContextUsageInfo): void;
  onSessionsChanged(): void;
  onRunReleased(runtime: SessionRuntime): void;
  createHost(context: PromptHostContext): AgentHost;
  buildCapabilities(
    config: AgentConfig,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[];
  buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string;
  /** 单轮运行结束后刷新各来源剩余额度/余额 */
  refreshQuota(): Promise<void>;
  /** SIWC 动态令牌回调；配置为 ChatGPT 订阅来源时使用 */
  siwcTokenProvider?: () => Promise<string>;
  /** 可选：经代理转发的 fetch 实现，供模型请求复用 */
  modelFetch?: typeof fetch;
  /** 模型客户端工厂；缺省使用 llm 包的 createModelClient */
  createModelClient?: typeof createModelClient;
}

/** 单轮对话执行器：在 Session 上开启 Turn 驱动模型循环，并将事件记录与标题生成分别委托出去 */
export class PromptRunner {
  private readonly titleGenerator: TitleGenerator;

  constructor(private readonly options: PromptRunnerOptions) {
    this.titleGenerator = new TitleGenerator({
      sessionStore: options.sessionStore,
      log: options.log,
      onTitleApplied: () => options.onSessionsChanged(),
      ...(options.siwcTokenProvider ? { siwcTokenProvider: options.siwcTokenProvider } : {}),
      ...(options.modelFetch ? { modelFetch: options.modelFetch } : {}),
      ...(options.createModelClient ? { createModelClient: options.createModelClient } : {}),
    });
  }

  async run(
    runtime: SessionRuntime,
    text: string,
    images: ImageAttachment[] = [],
    contexts: ChatContextItem[] = [],
    requestId?: string,
  ): Promise<void> {
    if (runtime.busy) {
      const reason = "上一条消息仍在处理收尾，请稍候再发送。";
      if (requestId && this.options.rejectPrompt) {
        // 明确拒绝并带回原始输入，界面据此撤销乐观消息、恢复草稿
        this.options.rejectPrompt(runtime, {
          requestId,
          reason,
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(contexts.length > 0 ? { contexts } : {}),
        });
      } else {
        this.options.notify(runtime, "info", reason);
      }
      return;
    }
    const input = String(text ?? "").trim();
    if (!input && images.length === 0 && contexts.length === 0) {
      return;
    }

    runtime.busy = true;
    const runId = ++runtime.runSeq;
    const abortController = new AbortController();
    runtime.abortController = abortController;
    const startedAt = Date.now();
    const run = this.executePrompt(
      runtime,
      runId,
      input,
      images,
      contexts,
      startedAt,
      abortController,
    );
    runtime.activeRunPromise = run;
    try {
      await run;
    } finally {
      if (runtime.activeRunPromise === run) {
        runtime.activeRunPromise = undefined;
      }
    }
  }

  private async executePrompt(
    runtime: SessionRuntime,
    runId: number,
    input: string,
    images: ImageAttachment[],
    contexts: ChatContextItem[],
    startedAt: number,
    abortController: AbortController,
  ): Promise<void> {
    contexts = normalizeContexts(contexts);
    const { configStore, sessionStore } = this.options;
    const log = (line: string) => this.options.log(line);
    const sessionId = runtime.sessionId;
    const recorder = new TurnRecorder({
      sessionId,
      startedAt,
      sessionStore,
      log,
      emitAgentEvent: (event) => this.options.emitAgentEvent(runtime, event),
      notify: (level, message) => this.options.notify(runtime, level, message),
    });

    const postContextUsage = (): void => {
      this.options.emitContextUsage(runtime, readContextUsage(runtime));
    };
    // 步骤推进或工具执行后刷新上下文占用投影（消息已写入或刚完成裁剪决策）
    const CONTEXT_USAGE_EVENTS = new Set<AgentEvent["type"]>([
      "assistant_start",
      "tool_start",
      "done",
      "aborted",
      "error",
    ]);
    const onEvent = (event: AgentEvent): void => {
      if (runId !== runtime.runSeq) {
        return;
      }
      recorder.handleEvent(event);
      if (CONTEXT_USAGE_EVENTS.has(event.type)) {
        postContextUsage();
      }
    };
    // step 内容与时间戳由内核 Step 定稿，记录器只负责落盘；与事件一样忽略过期运行
    const onStepClosed = (step: Step): void => {
      if (runId !== runtime.runSeq) {
        return;
      }
      recorder.recordStep(step);
    };

    try {
      await this.options.ensureInitialized();
      const { config, apiKey, searchApiKey } = await configStore.load();
      const modelLabel = modelDisplayName(config);
      runtime.turnCounter += 1;
      const turnId = `t${runtime.turnCounter}`;
      recorder.begin(turnId, modelLabel);

      let shouldGenerateTitle = false;
      let fallbackTitle = "";
      try {
        const result = await sessionStore.appendUser(sessionId, {
          turnId,
          ts: startedAt,
          content: input,
          images,
          contexts,
        });
        shouldGenerateTitle = result.created;
        fallbackTitle = result.fallbackTitle;
      } catch (error) {
        recorder.reportPersistError(error);
      }
      this.options.onSessionsChanged();
      if (shouldGenerateTitle) {
        const titleSeed = input || contexts.map((context) => formatContextLabel(context)).join("、");
        void this.titleGenerator.generate(sessionId, fallbackTitle, titleSeed, config, apiKey);
      }

      const capabilities = this.options.buildCapabilities(
        config,
        searchApiKey,
        runtime.sessionId,
      );
      runtime.toolkit.setCapabilities(capabilities);
      runtime.session.setSystemPrompt(
        this.options.buildSystemPromptFromCapabilities(capabilities),
      );
      runtime.session.setSupportsVision(config.supportsVision);
      runtime.session.setContextWindow(config.contextWindow);
      runtime.session.setMaxOutputTokens(resolveMaxOutputTokens(config));
      if (images.length > 0 && !config.supportsVision) {
        this.options.notify(
          runtime,
          "info",
          `当前模型未启用视觉输入，本轮 ${images.length} 张图片已对模型省略；可在模型设置中开启“支持图片输入（视觉）”。`,
        );
      }
      const host = this.options.createHost({
        runtime,
        config,
        ...(apiKey ? { apiKey } : {}),
      });
      const debugPrompt = process.env.RUNFOLD_DEBUG_PROMPT === "1";
      const modelFactory = this.options.createModelClient ?? createModelClient;
      const model = modelFactory(
        config,
        {
          ...(apiKey ? { apiKey } : {}),
          ...(this.options.siwcTokenProvider
            ? { tokenProvider: this.options.siwcTokenProvider }
            : {}),
          ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
        },
        debugPrompt ? log : undefined,
      );
      log(
        `[run ${runId}] session=${sessionId} provider=${config.provider} model=${config.model} search=${config.searchProvider} vision=${config.supportsVision} images=${images.length} contexts=${contexts.length} prompt=${JSON.stringify(input.slice(0, 120))}`,
      );
      const modelInput = await expandSkillCommand(input, this.options.skillManager, log);
      runtime.latestUserRequest = input;
      await runtime.session
        .beginTurn(new UserInput(buildUserPromptWithContext(modelInput, contexts), images))
        .run({
          model,
          permissionGate: host,
          interaction: host,
          toolEnv: host,
          log: (line) => host.log?.(line),
          signal: abortController.signal,
          onEvent,
          onStepClosed,
        });
    } catch (error) {
      if (runId === runtime.runSeq) {
        const message = error instanceof Error ? error.message : String(error);
        log(`[run ${runId}] 运行失败：${message}`);
        recorder.fail(message);
      }
    } finally {
      await recorder.flush();
      if (runId === runtime.runSeq) {
        runtime.busy = false;
        runtime.abortController = undefined;
        // 落盘完成且忙碌状态解除后，才向前端下发终止事件
        recorder.releaseTerminal();
        postContextUsage();
        void this.options.refreshQuota();
        this.options.onRunReleased(runtime);
        this.options.onSessionsChanged();
      }
    }
  }
}
