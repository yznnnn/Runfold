import type * as vscode from "vscode";
import {
  buildUserPromptWithContext,
  createModelClient,
  type AgentConfig,
  type AgentEvent,
  type Capability,
  type ChatContextItem,
  type ImageAttachment,
  type SessionStepRecord,
  type SessionToolCallRecord,
  type SessionTurnEndRecord,
  type TokenUsage,
  type TurnMeta,
} from "@native-agent/agent-core";
import type { ConfigStore } from "./config-store";
import { VsCodeAgentHost } from "./host";
import type { SessionManager, SessionRuntime } from "./session-manager";
import type { SessionStore } from "./session-store";
import type { SkillManager } from "./skills/manager";
import type { WebviewViewHost } from "./webview-view-host";

const MAX_UI_TOOL_RESULT = 12000;
const TITLE_TIMEOUT_MS = 15000;
const TITLE_SYSTEM_PROMPT =
  "你是会话标题生成器。请根据用户的第一条消息生成一个简洁的会话标题，只输出标题本身，不要引号、句号或解释，不超过 20 个汉字或 10 个英文单词，使用与用户消息相同的语言。";

interface BuildingToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status?: "done" | "error";
  result?: string;
  images?: ImageAttachment[];
  startedAt?: number;
  endedAt?: number;
}

interface BuildingStep {
  index: number;
  startedAt: number;
  reasoning: string;
  content: string;
  toolCalls: BuildingToolCall[];
  usage?: TokenUsage;
  generationMs?: number;
}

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
    apiKey: string | undefined,
    searchApiKey: string | undefined,
    sessionId?: string,
  ): Capability[];
  buildSystemPromptFromCapabilities(capabilities: readonly Capability[]): string;
  refreshBalance(config: AgentConfig, apiKey: string | undefined): Promise<void>;
}

/** 单轮对话执行器：驱动 AgentSession 并将事件转发到界面与会话日志 */
export class PromptRunner {
  constructor(private readonly options: PromptRunnerOptions) {}

  async run(
    runtime: SessionRuntime,
    text: string,
    images: ImageAttachment[] = [],
    contexts: ChatContextItem[] = [],
  ): Promise<void> {
    if (runtime.busy) {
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
    let modelLabel = "";
    let activeConfig: AgentConfig | undefined;
    let activeApiKey: string | undefined;
    let persistenceWarned = false;
    let turnId = "";
    let ended = false;
    let currentStep: BuildingStep | undefined;
    const persistTasks: Promise<void>[] = [];

    const reportPersistError = (error: unknown): void => {
      const message = error instanceof Error ? error.message : String(error);
      output.appendLine(`[storage] 写入会话失败：${message}`);
      if (!persistenceWarned) {
        persistenceWarned = true;
        viewHost.postToRuntime(runtime, {
          type: "notice",
          level: "error",
          message: `持久化写入失败：${message}。本次对话仍可继续，但重启后可能丢失记录。`,
        });
      }
    };

    const enqueuePersist = (task: () => Promise<void>): void => {
      persistTasks.push(task().catch(reportPersistError));
    };

    const ensureStep = (now: number): BuildingStep => {
      if (!currentStep) {
        currentStep = { index: 0, startedAt: now, reasoning: "", content: "", toolCalls: [] };
      }
      return currentStep;
    };

    const closeStep = (endedAt: number, interrupted: boolean): void => {
      if (!currentStep) {
        return;
      }
      const step = currentStep;
      currentStep = undefined;
      if (!step.reasoning && !step.content && step.toolCalls.length === 0) {
        return;
      }
      const toolCalls: SessionToolCallRecord[] = step.toolCalls.map((tool) => ({
        id: tool.id,
        name: tool.name,
        arguments: tool.arguments,
        status: tool.status ?? "error",
        result:
          tool.result ??
          JSON.stringify({ error: interrupted ? "已中止" : "工具未返回结果" }),
        ...(tool.images && tool.images.length > 0 ? { images: tool.images } : {}),
        ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
        endedAt: tool.endedAt ?? endedAt,
      }));
      const record: SessionStepRecord = {
        type: "step",
        turnId,
        index: step.index,
        startedAt: step.startedAt,
        endedAt,
        ...(step.reasoning ? { reasoning: step.reasoning } : {}),
        ...(step.content ? { content: step.content } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(step.usage ? { usage: step.usage } : {}),
        ...(step.generationMs !== undefined ? { generationMs: step.generationMs } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      };
      enqueuePersist(() => sessionStore.appendStep(sessionId, record));
    };

    const persistTurnEnd = (
      ts: number,
      finishReason: "completed" | "max_steps" | "aborted" | "error",
      error: string | undefined,
      meta: TurnMeta | undefined,
    ): void => {
      if (!turnId || ended) {
        return;
      }
      ended = true;
      const record: SessionTurnEndRecord = {
        type: "turn_end",
        turnId,
        ts,
        finishReason,
        ...(error ? { error } : {}),
        ...(meta ? { meta } : {}),
      };
      enqueuePersist(() => sessionStore.appendTurnEnd(sessionId, record));
    };

    const onEvent = (event: AgentEvent): void => {
      if (runId !== runtime.runSeq) {
        return;
      }
      const now = Date.now();
      let outputEvent: AgentEvent = event;
      let persistedMeta: TurnMeta | undefined;
      if (event.type === "done" || event.type === "aborted" || event.type === "error") {
        persistedMeta = event.meta ?? {
          model: modelLabel || "未知模型",
          elapsedMs: now - startedAt,
          timestamp: now,
        };
        outputEvent = { ...event, meta: persistedMeta };
      }

      switch (event.type) {
        case "assistant_start": {
          closeStep(now, false);
          currentStep = {
            index: event.step,
            startedAt: now,
            reasoning: "",
            content: "",
            toolCalls: [],
          };
          break;
        }
        case "reasoning_delta": {
          ensureStep(now).reasoning += event.delta;
          break;
        }
        case "text_delta": {
          ensureStep(now).content += event.delta;
          break;
        }
        case "step_usage": {
          const step = ensureStep(now);
          step.usage = event.usage;
          step.generationMs = Math.max(0, now - step.startedAt);
          break;
        }
        case "tool_start": {
          const step = ensureStep(now);
          const existing = step.toolCalls.find((tool) => tool.id === event.call.id);
          if (existing) {
            existing.name = event.call.name;
            existing.arguments = event.call.arguments;
            existing.startedAt = now;
          } else {
            step.toolCalls.push({
              id: event.call.id,
              name: event.call.name,
              arguments: event.call.arguments,
              startedAt: now,
            });
          }
          break;
        }
        case "tool_result": {
          const step = ensureStep(now);
          const status: "done" | "error" = event.ok ? "done" : "error";
          const existing = step.toolCalls.find((tool) => tool.id === event.callId);
          if (existing) {
            existing.status = status;
            existing.result = event.content;
            if (event.images && event.images.length > 0) {
              existing.images = event.images;
            }
            if (event.arguments) {
              existing.arguments = event.arguments;
            }
            existing.endedAt = now;
          } else {
            step.toolCalls.push({
              id: event.callId,
              name: event.name,
              arguments: event.arguments ?? {},
              status,
              result: event.content,
              ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
              endedAt: now,
            });
          }
          break;
        }
        case "done": {
          closeStep(now, false);
          persistTurnEnd(persistedMeta?.timestamp ?? now, event.finishReason, undefined, persistedMeta);
          break;
        }
        case "aborted": {
          closeStep(now, true);
          persistTurnEnd(persistedMeta?.timestamp ?? now, "aborted", undefined, persistedMeta);
          break;
        }
        case "error": {
          closeStep(now, true);
          persistTurnEnd(
            persistedMeta?.timestamp ?? now,
            "error",
            event.message,
            persistedMeta,
          );
          break;
        }
      }

      if (outputEvent.type === "tool_result" && outputEvent.content.length > MAX_UI_TOOL_RESULT) {
        viewHost.postToRuntime(runtime, {
          type: "agent_event",
          event: {
            ...outputEvent,
            content: `${outputEvent.content.slice(0, MAX_UI_TOOL_RESULT)}\n…(结果已截断)`,
          },
        });
        return;
      }
      viewHost.postToRuntime(runtime, { type: "agent_event", event: outputEvent });
    };

    try {
      await this.options.ensureInitialized();
      const { config, apiKey, searchApiKey } = await configStore.load();
      activeConfig = config;
      activeApiKey = apiKey;
      modelLabel = modelDisplayName(config);
      runtime.turnCounter += 1;
      turnId = `t${runtime.turnCounter}`;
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
        reportPersistError(error);
      }
      sessionManager.broadcastSessionList();
      if (shouldGenerateTitle) {
        const titleSeed =
          input ||
          contexts
            .map((context) =>
              context.kind === "file"
                ? context.path
                : `${context.path}:${context.startLine}-${context.endLine}`,
            )
            .join("、");
        void this.generateSessionTitle(sessionId, fallbackTitle, titleSeed, config, apiKey);
      }

      const capabilities = this.options.buildCapabilities(
        config,
        apiKey,
        searchApiKey,
        runtime.sessionId,
      );
      runtime.toolkit.setCapabilities(capabilities);
      runtime.session.setSystemPrompt(
        this.options.buildSystemPromptFromCapabilities(capabilities),
      );
      runtime.session.setSupportsVision(config.supportsVision);
      runtime.session.setContextWindow(config.contextWindow);
      if (images.length > 0 && !config.supportsVision) {
        viewHost.postToRuntime(runtime, {
          type: "notice",
          level: "info",
          message: `当前模型未启用视觉输入，本轮 ${images.length} 张图片已对模型省略；可在模型设置中开启“支持图片输入（视觉）”。`,
        });
      }
      const host = new VsCodeAgentHost(
        (request) => sessionManager.requestApproval(runtime, request),
        (request) => sessionManager.requestQuestion(runtime, request),
        output,
        (dataUrl, name) => sessionManager.normalizeImageForModel(runtime, dataUrl, name),
      );
      const debugPrompt = process.env.NATIVE_AGENT_DEBUG_PROMPT === "1";
      const model = createModelClient(
        config,
        apiKey,
        debugPrompt ? (line) => output.appendLine(line) : undefined,
      );
      output.appendLine(
        `[run ${runId}] session=${sessionId} provider=${config.provider} model=${config.model} search=${config.searchProvider} vision=${config.supportsVision} images=${images.length} contexts=${contexts.length} prompt=${JSON.stringify(input.slice(0, 120))}`,
      );
      const modelInput = await this.expandSkillCommand(input);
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
        const finishedAt = Date.now();
        const message = error instanceof Error ? error.message : String(error);
        const meta: TurnMeta = {
          model: modelLabel || "未知模型",
          elapsedMs: finishedAt - startedAt,
          timestamp: finishedAt,
        };
        output.appendLine(`[run ${runId}] 运行失败：${message}`);
        viewHost.postToRuntime(runtime, {
          type: "agent_event",
          event: { type: "error", message, meta },
        });
        if (turnId && !ended) {
          closeStep(finishedAt, true);
          persistTurnEnd(finishedAt, "error", message, meta);
        }
      }
    } finally {
      await Promise.allSettled(persistTasks);
      if (runId === runtime.runSeq) {
        runtime.busy = false;
        runtime.abortController = undefined;
        if (activeConfig) {
          void this.options.refreshBalance(activeConfig, activeApiKey);
        }
        sessionManager.releaseRuntime(runtime);
        sessionManager.broadcastSessionList();
      }
    }
  }

  /** 解析输入框开头的 /技能名，手动加载技能并拼接进模型请求 */
  private async expandSkillCommand(rawInput: string): Promise<string> {
    const match = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(rawInput.trim());
    if (!match) {
      return rawInput;
    }
    const name = match[1]!;
    const rest = (match[2] ?? "").trim();
    if (!this.options.skillManager.getPromptSkills().some((skill) => skill.name === name)) {
      return rawInput;
    }
    try {
      const content = await this.options.skillManager.loadForAgent(name);
      this.options.output.appendLine(`[skill] 手动加载 ${name}${rest ? "（附带请求）" : ""}`);
      if (rest) {
        return `用户通过 /${name} 手动加载了技能，请严格按下面的技能说明完成任务。\n\n<skill name="${name}">\n${content}\n</skill>\n\n用户请求：\n${rest}`;
      }
      return `用户通过 /${name} 手动加载了技能。请确认已加载该技能并简短说明已准备就绪，等待用户后续指令，不要调用工具。\n\n<skill name="${name}">\n${content}\n</skill>`;
    } catch (error) {
      this.options.output.appendLine(
        `[skill] 手动加载 ${name} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return rawInput;
    }
  }

  private async generateSessionTitle(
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
      const model = createModelClient({ ...config, searchProvider: "off" }, apiKey);
      const response = await model.complete(
        [
          { role: "system", content: TITLE_SYSTEM_PROMPT },
          { role: "user", content: promptInput.slice(0, 2000) },
        ],
        [],
        { signal: controller.signal },
      );
      if (!response.text.trim()) {
        this.options.output.appendLine(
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
        this.options.output.appendLine(
          `[title] session=${sessionId} 已用当前模型生成标题：${applied}`,
        );
        this.options.sessionManager.broadcastSessionList();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(
        `[title] session=${sessionId} 生成会话标题失败，保留默认标题：${message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
