import type * as vscode from "vscode";
import {
  buildUserPromptWithContext,
  formatContextLabel,
  type AgentConfig,
  type AgentEvent,
  type Capability,
  type ChatContextItem,
  type ImageAttachment,
} from "@runfold/agent-core";
import { createModelClient } from "@runfold/llm";
import type { ConfigStore } from "../../config-store";
import { VsCodeAgentHost } from "../../host";
import type { SkillManager } from "../../skills/manager";
import type { WebviewViewHost } from "../../webview-view-host";
import type { SessionManager } from "../runtime/session-manager";
import { readContextUsage, type SessionRuntime } from "../runtime/session-runtime";
import { resolveMaxOutputTokens } from "../runtime/context-budget";
import type { SessionStore } from "@runfold/storage";
import { expandSkillCommand } from "./skill-command";
import { TitleGenerator } from "./title-generator";
import { TurnRecorder } from "./turn-recorder";

function modelDisplayName(config: AgentConfig): string {
  return config.provider === "mock" ? "Mock 模型" : config.model || "(未设置模型)";
}

export interface PromptRunnerOptions {
  output: vscode.OutputChannel;
  ensureInitialized(): Promise<void>;
  configStore: ConfigStore;
  sessionStore: SessionStore;
  skillManager: SkillManager;
  viewHost: WebviewViewHost;
  sessionManager: SessionManager;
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
}

/** 单轮对话执行器：驱动 AgentSession，并将事件记录与标题生成分别委托出去 */
export class PromptRunner {
  private readonly titleGenerator: TitleGenerator;

  constructor(private readonly options: PromptRunnerOptions) {
    this.titleGenerator = new TitleGenerator({
      output: options.output,
      sessionStore: options.sessionStore,
      sessionManager: options.sessionManager,
      siwcTokenProvider: options.siwcTokenProvider,
      modelFetch: options.modelFetch,
    });
  }

  async run(
    runtime: SessionRuntime,
    text: string,
    images: ImageAttachment[] = [],
    contexts: ChatContextItem[] = [],
  ): Promise<void> {
    if (runtime.busy) {
      this.options.viewHost.postToRuntime(runtime, {
        type: "notice",
        level: "info",
        message: "上一条消息仍在处理收尾，请稍候再发送。",
      });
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
    const { output, configStore, sessionStore, viewHost, sessionManager } = this.options;
    const sessionId = runtime.sessionId;
    const recorder = new TurnRecorder({
      sessionId,
      startedAt,
      sessionStore,
      log: (line) => output.appendLine(line),
      emitAgentEvent: (event) => viewHost.postToRuntime(runtime, { type: "agent_event", event }),
      notify: (level, message) => viewHost.postToRuntime(runtime, { type: "notice", level, message }),
    });

    const postContextUsage = (): void => {
      viewHost.postToRuntime(runtime, {
        type: "context_usage",
        usage: readContextUsage(runtime),
      });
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
      sessionManager.broadcastSessionList();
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
        viewHost.postToRuntime(runtime, {
          type: "notice",
          level: "info",
          message: `当前模型未启用视觉输入，本轮 ${images.length} 张图片已对模型省略；可在模型设置中开启“支持图片输入（视觉）”。`,
        });
      }
      const host = new VsCodeAgentHost(
        (request, options) =>
          sessionManager.authorize(runtime, request, {
            config,
            ...(apiKey ? { apiKey } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(this.options.siwcTokenProvider
              ? { siwcTokenProvider: this.options.siwcTokenProvider }
              : {}),
            ...(this.options.modelFetch ? { modelFetch: this.options.modelFetch } : {}),
          }),
        (request) => sessionManager.requestApproval(runtime, request),
        (request) => sessionManager.requestQuestion(runtime, request),
        output,
        (dataUrl, name) => sessionManager.normalizeImageForModel(runtime, dataUrl, name),
      );
      const debugPrompt = process.env.RUNFOLD_DEBUG_PROMPT === "1";
      const model = createModelClient(
        config,
        {
          apiKey,
          tokenProvider: this.options.siwcTokenProvider,
          ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
        },
        debugPrompt ? (line) => output.appendLine(line) : undefined,
      );
      output.appendLine(
        `[run ${runId}] session=${sessionId} provider=${config.provider} model=${config.model} search=${config.searchProvider} vision=${config.supportsVision} images=${images.length} contexts=${contexts.length} prompt=${JSON.stringify(input.slice(0, 120))}`,
      );
      const modelInput = await expandSkillCommand(input, this.options.skillManager, output);
      runtime.latestUserRequest = input;
      await runtime.session.send(
        buildUserPromptWithContext(modelInput, contexts),
        {
          host,
          model,
          signal: abortController.signal,
          onEvent,
        },
        images,
      );
    } catch (error) {
      if (runId === runtime.runSeq) {
        const message = error instanceof Error ? error.message : String(error);
        output.appendLine(`[run ${runId}] 运行失败：${message}`);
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
        sessionManager.releaseRuntime(runtime);
        sessionManager.broadcastSessionList();
      }
    }
  }
}
