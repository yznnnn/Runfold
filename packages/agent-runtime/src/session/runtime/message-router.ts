import {
  normalizeContexts,
  type AgentConfig,
  type ChatContextItem,
  type ImageAttachment,
} from "@runfold/agent-core";
import { listProviderPresets } from "@runfold/llm";
import type { ModelSourceInfo, SpeechStatusInfo } from "@runfold/protocol";
import { toPublicConfig, type ConfigStore } from "../../config-store.ts";
import { isPermissionMode } from "../../permissions/policy.ts";
import type { SkillManager } from "../../skills/manager";
import { normalizeImages, normalizeQuestionResponse } from "../../webview-input.ts";
import type { SessionViewSink } from "./ports";
import type { SessionStore } from "@runfold/storage";
import type { SessionInteractions } from "./interactions";
import type { SessionMediaController } from "./media-controller.ts";
import { readContextUsage, type SessionRuntime } from "./session-runtime.ts";

export interface SessionMessageRouterOptions {
  viewHost: SessionViewSink;
  configStore: ConfigStore;
  sessionStore: SessionStore;
  skillManager: SkillManager;
  interactions: SessionInteractions;
  media: SessionMediaController;
  ensureInitialized(): Promise<void>;
  buildSystemPrompt(config: AgentConfig, searchApiKey?: string): string;
  runPrompt(
    runtime: SessionRuntime,
    text: string,
    images?: ImageAttachment[],
    contexts?: ChatContextItem[],
    requestId?: string,
  ): Promise<void>;
  openContext(runtime: SessionRuntime, context: ChatContextItem): Promise<void>;
  openUrl(runtime: SessionRuntime, url: string): Promise<void>;
  exportHtml(runtime: SessionRuntime, bodyHtml: string): Promise<void>;
  getSources(): Promise<ModelSourceInfo[]>;
  activateSource(id: string): Promise<void>;
  getSpeechStatus(): Promise<SpeechStatusInfo>;
  /** 执行本地语音转写并将 transcribe_result 回发给对应会话面板 */
  transcribeAudio(
    runtime: SessionRuntime,
    requestId: string,
    pcmBase64: string,
    sampleRate: number,
  ): Promise<void>;
  /** 记录被拒绝的无效 Webview 消息 */
  log(line: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * 会话 Webview 消息路由器：按消息类型分发给交互、单轮运行与编辑器动作，
 * 对来自 Webview 的原始消息做运行时校验与参数归一化（不信任静态类型），
 * 关键消息字段无效时直接忽略并记录日志，避免无效授权或错误调度。
 */
export class SessionMessageRouter {
  constructor(private readonly options: SessionMessageRouterOptions) {}

  async handle(runtime: SessionRuntime, raw: unknown): Promise<void> {
    if (!isRecord(raw) || typeof raw.type !== "string") {
      this.warn(runtime, "忽略无效消息：缺少消息类型");
      return;
    }
    const message = raw;
    const { viewHost, configStore, sessionStore, skillManager } = this.options;
    switch (message.type) {
      case "init": {
        await this.options.ensureInitialized();
        const { config, apiKey, searchApiKey } = await configStore.load();
        const sources = await this.options.getSources();
        const speech = await this.options.getSpeechStatus();
        viewHost.postToRuntime(runtime, {
          type: "init",
          config: toPublicConfig(config, apiKey, searchApiKey),
          providers: listProviderPresets(),
          busy: runtime.busy,
          systemPrompt: this.options.buildSystemPrompt(config, searchApiKey),
          skills: skillManager.getPromptSkills(),
          sources,
          speech,
          permissionMode: runtime.permissionMode,
          mediaCapture: this.options.media.mode,
        });
        const loaded = await sessionStore.loadSession(runtime.sessionId);
        viewHost.postToRuntime(runtime, {
          type: "session_loaded",
          sessionId: runtime.sessionId,
          events: loaded?.events ?? [],
        });
        viewHost.postToRuntime(runtime, {
          type: "context_usage",
          usage: readContextUsage(runtime),
        });
        runtime.webviewReady = true;
        for (const context of runtime.pendingContexts.splice(0)) {
          viewHost.postToRuntime(runtime, { type: "context_added", context });
        }
        break;
      }
      case "activate_source": {
        const id = nonEmptyString(message.id);
        if (!id) {
          this.warn(runtime, "忽略无效的 activate_source：缺少来源 id");
          break;
        }
        await this.options.activateSource(id);
        break;
      }
      case "send_prompt": {
        if (typeof message.text !== "string") {
          this.warn(runtime, "忽略无效的 send_prompt：text 不是字符串");
          break;
        }
        await this.options.runPrompt(
          runtime,
          message.text,
          normalizeImages(message.images),
          normalizeContexts(message.contexts),
          nonEmptyString(message.requestId),
        );
        break;
      }
      case "approval_response": {
        const requestId = nonEmptyString(message.requestId);
        if (!requestId || typeof message.approved !== "boolean") {
          this.warn(
            runtime,
            `忽略无效的审批响应：requestId=${JSON.stringify(message.requestId)} approved=${typeof message.approved}`,
          );
          break;
        }
        this.options.interactions.resolveApproval(runtime, requestId, message.approved);
        break;
      }
      case "set_permission_mode": {
        if (!isPermissionMode(message.mode)) {
          this.warn(
            runtime,
            `忽略无效的 set_permission_mode：mode=${JSON.stringify(message.mode)}`,
          );
          break;
        }
        runtime.permissionMode = message.mode;
        this.options.log(
          `[permission] session=${runtime.sessionId} mode switched to ${message.mode}`,
        );
        viewHost.postToRuntime(runtime, { type: "permission_mode", mode: message.mode });
        break;
      }
      case "answer_question": {
        const requestId = nonEmptyString(message.requestId);
        if (!requestId) {
          this.warn(runtime, "忽略无效的 answer_question：缺少 requestId");
          break;
        }
        this.options.interactions.resolveQuestion(
          runtime,
          requestId,
          normalizeQuestionResponse(message.response),
        );
        break;
      }
      case "normalize_image_response": {
        const requestId = nonEmptyString(message.requestId);
        if (!requestId) {
          this.warn(runtime, "忽略无效的 normalize_image_response：缺少 requestId");
          break;
        }
        const image = message.image;
        const error = typeof message.error === "string" ? message.error : undefined;
        this.options.interactions.resolveImageNormalization(runtime, {
          type: "normalize_image_response",
          requestId,
          ...(image !== undefined ? { image: image as ImageAttachment } : {}),
          ...(error !== undefined ? { error } : {}),
        });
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
        if (typeof message.bodyHtml !== "string") {
          this.warn(runtime, "忽略无效的 export_html：bodyHtml 不是字符串");
          break;
        }
        await this.options.exportHtml(runtime, message.bodyHtml);
        break;
      }
      case "open_context": {
        const context = normalizeContexts([message.context])[0];
        if (!context) {
          this.warn(runtime, "忽略无效的 open_context：上下文格式不正确");
          break;
        }
        await this.options.openContext(runtime, context);
        break;
      }
      case "open_url": {
        const url = typeof message.url === "string" ? message.url.trim() : "";
        if (/^https?:\/\//i.test(url)) {
          await this.options.openUrl(runtime, url);
        } else {
          this.warn(runtime, "忽略无效的 open_url：仅允许 http/https 地址");
        }
        break;
      }
      case "voice_capture_start": {
        await this.options.media.startVoice(runtime);
        break;
      }
      case "voice_capture_stop": {
        const requestId = nonEmptyString(message.requestId);
        if (!requestId) {
          this.warn(runtime, "忽略无效的 voice_capture_stop：缺少 requestId");
          break;
        }
        await this.options.media.stopVoice(runtime, requestId);
        break;
      }
      case "voice_capture_cancel": {
        this.options.media.cancelVoice(runtime);
        break;
      }
      case "camera_capture_start": {
        await this.options.media.startCamera(runtime);
        break;
      }
      case "camera_capture_photo": {
        const requestId = nonEmptyString(message.requestId);
        if (!requestId) {
          this.warn(runtime, "忽略无效的 camera_capture_photo：缺少 requestId");
          break;
        }
        await this.options.media.captureCameraPhoto(runtime, requestId);
        break;
      }
      case "camera_capture_close": {
        this.options.media.closeCamera(runtime);
        break;
      }
      case "transcribe_audio": {
        const requestId = nonEmptyString(message.requestId);
        const pcmBase64 = typeof message.pcmBase64 === "string" ? message.pcmBase64 : "";
        const sampleRate = typeof message.sampleRate === "number" ? message.sampleRate : Number.NaN;
        if (!requestId || !pcmBase64 || !Number.isFinite(sampleRate)) {
          this.warn(
            runtime,
            `忽略无效的 transcribe_audio：requestId=${JSON.stringify(message.requestId)} pcmBase64=${typeof message.pcmBase64} sampleRate=${typeof message.sampleRate}`,
          );
          break;
        }
        await this.options.transcribeAudio(runtime, requestId, pcmBase64, sampleRate);
        break;
      }
      default:
        break;
    }
  }

  private warn(runtime: SessionRuntime, message: string): void {
    this.options.log(`[session:${runtime.sessionId}] ${message}`);
  }
}
