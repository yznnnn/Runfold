import * as crypto from "node:crypto";
import type * as vscode from "vscode";
import type {
  ApprovalRequest,
  ImageAttachment,
  UserQuestionRequest,
  UserQuestionResponse,
} from "@native-agent/agent-core";
import type { WebviewToExtensionMessage } from "@native-agent/protocol";
import { normalizeImageAttachment } from "../../webview-input";
import type { WebviewViewHost } from "../../webview-view-host";
import type { SessionRuntime } from "./session-runtime";

const IMAGE_NORMALIZATION_TIMEOUT_MS = 20000;
const IMAGE_NORMALIZATION_CACHE_LIMIT = 32;

type ImageNormalizationResult = { image?: ImageAttachment; error?: string };

export interface SessionInteractionsOptions {
  output: vscode.OutputChannel;
  viewHost: WebviewViewHost;
}

/**
 * 会话运行期的等待交互集中管理：工具审批、用户提问、图片归一化请求。
 * 请求按 sessionId 归属，会话关闭或中止时可按会话整体拒绝。
 */
export class SessionInteractions {
  private readonly pendingApprovals = new Map<string, Map<string, (approved: boolean) => void>>();
  private readonly pendingQuestions = new Map<
    string,
    Map<string, (response: UserQuestionResponse) => void>
  >();
  private readonly pendingImageRequests = new Map<
    string,
    Map<string, (response: ImageNormalizationResult) => void>
  >();
  private readonly imageNormalizationCache = new Map<string, ImageAttachment>();

  constructor(private readonly options: SessionInteractionsOptions) {}

  requestApproval(runtime: SessionRuntime, request: ApprovalRequest): Promise<boolean> {
    if (!runtime.panel) {
      return Promise.resolve(false);
    }
    this.options.output.appendLine(
      `[approval] id=${request.id} session=${runtime.sessionId} tool=${request.toolName} summary=${request.summary}`,
    );
    return new Promise<boolean>((resolve) => {
      this.sessionApprovals(runtime.sessionId).set(request.id, resolve);
      this.options.viewHost.postToRuntime(runtime, { type: "approval_request", request });
    });
  }

  resolveApproval(runtime: SessionRuntime, requestId: string, approved: boolean): void {
    const pending = this.pendingApprovals.get(runtime.sessionId);
    const resolve = pending?.get(requestId);
    if (!pending || !resolve) {
      return;
    }
    pending.delete(requestId);
    if (pending.size === 0) {
      this.pendingApprovals.delete(runtime.sessionId);
    }
    resolve(approved);
    this.options.viewHost.postToRuntime(runtime, {
      type: "approval_resolved",
      requestId,
      approved,
    });
  }

  rejectAllApprovals(runtime: SessionRuntime): void {
    const pending = this.pendingApprovals.get(runtime.sessionId);
    if (!pending || pending.size === 0) {
      return;
    }
    this.pendingApprovals.delete(runtime.sessionId);
    for (const [requestId, resolve] of pending) {
      resolve(false);
      this.options.viewHost.postToRuntime(runtime, {
        type: "approval_resolved",
        requestId,
        approved: false,
      });
    }
  }

  requestQuestion(
    runtime: SessionRuntime,
    request: UserQuestionRequest,
  ): Promise<UserQuestionResponse> {
    if (!runtime.panel) {
      return Promise.resolve({ status: "cancelled" });
    }
    this.options.output.appendLine(
      `[question] id=${request.id} session=${runtime.sessionId} questions=${request.questions.length}`,
    );
    return new Promise<UserQuestionResponse>((resolve) => {
      this.sessionQuestions(runtime.sessionId).set(request.id, resolve);
    });
  }

  resolveQuestion(
    runtime: SessionRuntime,
    requestId: string,
    response: UserQuestionResponse,
  ): void {
    const pending = this.pendingQuestions.get(runtime.sessionId);
    const resolve = pending?.get(requestId);
    if (!pending || !resolve) {
      return;
    }
    pending.delete(requestId);
    if (pending.size === 0) {
      this.pendingQuestions.delete(runtime.sessionId);
    }
    this.options.output.appendLine(
      `[question] id=${requestId} session=${runtime.sessionId} status=${response.status}`,
    );
    resolve(response);
  }

  rejectAllQuestions(runtime: SessionRuntime): void {
    const pending = this.pendingQuestions.get(runtime.sessionId);
    if (!pending || pending.size === 0) {
      return;
    }
    this.pendingQuestions.delete(runtime.sessionId);
    for (const [requestId, resolve] of pending) {
      this.options.output.appendLine(
        `[question] id=${requestId} session=${runtime.sessionId} status=cancelled`,
      );
      resolve({ status: "cancelled" });
    }
  }

  /** 工具读取图片时复用 Webview 的 canvas 归一化管线，并缓存结果避免重复压缩 */
  async normalizeImageForModel(
    runtime: SessionRuntime,
    dataUrl: string,
    name: string,
  ): Promise<ImageAttachment> {
    const cacheKey = crypto.createHash("sha256").update(dataUrl).digest("hex");
    const cached = this.imageNormalizationCache.get(cacheKey);
    if (cached) {
      this.imageNormalizationCache.delete(cacheKey);
      this.imageNormalizationCache.set(cacheKey, cached);
      return { ...cached, ...(name ? { name } : {}) };
    }
    const normalized = await this.requestImageNormalization(runtime, dataUrl, name);
    this.imageNormalizationCache.set(cacheKey, normalized);
    if (this.imageNormalizationCache.size > IMAGE_NORMALIZATION_CACHE_LIMIT) {
      const oldest = this.imageNormalizationCache.keys().next().value;
      if (oldest !== undefined) {
        this.imageNormalizationCache.delete(oldest);
      }
    }
    return normalized;
  }

  resolveImageNormalization(
    runtime: SessionRuntime,
    message: Extract<WebviewToExtensionMessage, { type: "normalize_image_response" }>,
  ): void {
    const pending = this.pendingImageRequests.get(runtime.sessionId);
    const resolve = pending?.get(message.requestId);
    if (!pending || !resolve) {
      return;
    }
    pending.delete(message.requestId);
    if (pending.size === 0) {
      this.pendingImageRequests.delete(runtime.sessionId);
    }
    const image = normalizeImageAttachment(message.image);
    if (image) {
      resolve({ image });
    } else {
      resolve({ error: message.error || "图片归一化返回无效结果" });
    }
  }

  rejectAllImageRequests(runtime: SessionRuntime, reason: string): void {
    const pending = this.pendingImageRequests.get(runtime.sessionId);
    if (!pending || pending.size === 0) {
      return;
    }
    this.pendingImageRequests.delete(runtime.sessionId);
    for (const resolve of pending.values()) {
      resolve({ error: reason });
    }
  }

  private requestImageNormalization(
    runtime: SessionRuntime,
    dataUrl: string,
    name: string,
  ): Promise<ImageAttachment> {
    if (!runtime.panel) {
      return Promise.reject(new Error("当前没有可用的会话窗口，无法压缩图片"));
    }
    const requestId = crypto.randomUUID();
    return new Promise<ImageAttachment>((resolve, reject) => {
      const pending = this.sessionImageRequests(runtime.sessionId);
      const timer = setTimeout(() => {
        if (!pending.delete(requestId)) {
          return;
        }
        reject(new Error("图片归一化超时"));
      }, IMAGE_NORMALIZATION_TIMEOUT_MS);
      pending.set(requestId, ({ image, error }) => {
        clearTimeout(timer);
        if (image) {
          resolve(image);
        } else {
          reject(new Error(error || "图片归一化失败"));
        }
      });
      this.options.viewHost.postToRuntime(runtime, {
        type: "normalize_image_request",
        requestId,
        dataUrl,
        name,
      });
    });
  }

  private sessionApprovals(sessionId: string): Map<string, (approved: boolean) => void> {
    let pending = this.pendingApprovals.get(sessionId);
    if (!pending) {
      pending = new Map();
      this.pendingApprovals.set(sessionId, pending);
    }
    return pending;
  }

  private sessionQuestions(
    sessionId: string,
  ): Map<string, (response: UserQuestionResponse) => void> {
    let pending = this.pendingQuestions.get(sessionId);
    if (!pending) {
      pending = new Map();
      this.pendingQuestions.set(sessionId, pending);
    }
    return pending;
  }

  private sessionImageRequests(
    sessionId: string,
  ): Map<string, (response: ImageNormalizationResult) => void> {
    let pending = this.pendingImageRequests.get(sessionId);
    if (!pending) {
      pending = new Map();
      this.pendingImageRequests.set(sessionId, pending);
    }
    return pending;
  }
}
