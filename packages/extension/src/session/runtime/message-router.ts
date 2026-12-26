import {
  normalizeContexts,
  type AgentConfig,
  type ChatContextItem,
  type ImageAttachment,
} from "@native-agent/agent-core";
import { listProviderPresets } from "@native-agent/llm";
import type {
  ModelSourceInfo,
  WebviewToExtensionMessage,
} from "@native-agent/protocol";
import { toPublicConfig, type ConfigStore } from "../../config-store";
import type { SkillManager } from "../../skills/manager";
import { normalizeImages, normalizeQuestionResponse } from "../../webview-input";
import type { WebviewViewHost } from "../../webview-view-host";
import type { SessionStore } from "../store/session-store";
import type { SessionInteractions } from "./interactions";
import type { SessionRuntime } from "./session-runtime";

export interface SessionMessageRouterOptions {
  viewHost: WebviewViewHost;
  configStore: ConfigStore;
  sessionStore: SessionStore;
  skillManager: SkillManager;
  interactions: SessionInteractions;
  ensureInitialized(): Promise<void>;
  buildSystemPrompt(config: AgentConfig, apiKey?: string, searchApiKey?: string): string;
  runPrompt(
    runtime: SessionRuntime,
    text: string,
    images?: ImageAttachment[],
    contexts?: ChatContextItem[],
  ): Promise<void>;
  openContext(runtime: SessionRuntime, context: ChatContextItem): Promise<void>;
  openUrl(runtime: SessionRuntime, url: string): Promise<void>;
  exportHtml(runtime: SessionRuntime, bodyHtml: string): Promise<void>;
  getSources(): Promise<ModelSourceInfo[]>;
  activateSource(id: string): Promise<void>;
}

/**
 * 会话 Webview 消息路由器：按消息类型分发给交互、单轮运行与编辑器动作，
 * 只做协议解析与参数归一化，不持有会话注册表。
 */
export class SessionMessageRouter {
  constructor(private readonly options: SessionMessageRouterOptions) {}

  async handle(runtime: SessionRuntime, message: WebviewToExtensionMessage): Promise<void> {
    const { viewHost, configStore, sessionStore, skillManager } = this.options;
    switch (message.type) {
      case "init": {
        await this.options.ensureInitialized();
        const { config, apiKey, searchApiKey } = await configStore.load();
        const sources = await this.options.getSources();
        viewHost.postToRuntime(runtime, {
          type: "init",
          config: toPublicConfig(config, apiKey, searchApiKey),
          providers: listProviderPresets(),
          busy: runtime.busy,
          systemPrompt: this.options.buildSystemPrompt(config, apiKey, searchApiKey),
          skills: skillManager.getPromptSkills(),
          sources,
        });
        const loaded = await sessionStore.loadSession(runtime.sessionId);
        viewHost.postToRuntime(runtime, {
          type: "session_loaded",
          sessionId: runtime.sessionId,
          events: loaded?.events ?? [],
        });
        runtime.webviewReady = true;
        for (const context of runtime.pendingContexts.splice(0)) {
          viewHost.postToRuntime(runtime, { type: "context_added", context });
        }
        break;
      }
      case "activate_source": {
        await this.options.activateSource(message.id);
        break;
      }
      case "send_prompt": {
        await this.options.runPrompt(
          runtime,
          message.text,
          normalizeImages(message.images),
          normalizeContexts(message.contexts),
        );
        break;
      }
      case "approval_response": {
        this.options.interactions.resolveApproval(
          runtime,
          message.requestId,
          Boolean(message.approved),
        );
        break;
      }
      case "answer_question": {
        this.options.interactions.resolveQuestion(
          runtime,
          message.requestId,
          normalizeQuestionResponse(message.response),
        );
        break;
      }
      case "normalize_image_response": {
        this.options.interactions.resolveImageNormalization(runtime, message);
        break;
      }
      case "abort": {
        runtime.abortController?.abort();
        this.options.interactions.rejectAllApprovals(runtime);
        this.options.interactions.rejectAllQuestions(runtime);
        this.options.interactions.rejectAllImageRequests(runtime, "已中止");
        break;
      }
      case "get_session_details": {
        try {
          const details = await sessionStore.getSessionDetails(runtime.sessionId);
          viewHost.postToRuntime(runtime, { type: "session_details", details });
        } catch (error) {
          viewHost.postToRuntime(runtime, {
            type: "notice",
            level: "error",
            message: `读取会话详情失败：${error instanceof Error ? error.message : String(error)}`,
          });
        }
        break;
      }
      case "export_html": {
        await this.options.exportHtml(runtime, String(message.bodyHtml ?? ""));
        break;
      }
      case "open_context": {
        await this.options.openContext(runtime, message.context);
        break;
      }
      case "open_url": {
        const url = String(message.url ?? "").trim();
        if (/^https?:\/\//i.test(url)) {
          await this.options.openUrl(runtime, url);
        }
        break;
      }
      default:
        break;
    }
  }
}
