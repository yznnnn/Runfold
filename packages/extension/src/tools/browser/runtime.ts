import type { ToolContext, ToolExecutionResult } from "@native-agent/agent-core/types";
import type { BrowserManager } from "../../browser/manager";
import type { BrowserSession } from "../../browser/session";

export interface BrowserToolsOptions {
  manager: BrowserManager;
  sessionId: string;
  ensurePanel: () => Promise<void>;
  log?: (line: string) => void;
}

/**
 * 浏览器工具的共享运行时能力：
 * 会话获取、浏览器投影面板准备、会话级信任审批与拒绝结果构造。
 */
export class BrowserToolRuntime {
  private readonly manager: BrowserManager;
  private readonly sessionId: string;
  private readonly ensurePanel: () => Promise<void>;

  constructor(options: BrowserToolsOptions) {
    this.manager = options.manager;
    this.sessionId = options.sessionId;
    this.ensurePanel = options.ensurePanel;
  }

  deniedResult(): ToolExecutionResult {
    return {
      ok: false,
      content: JSON.stringify({ error: "用户拒绝了浏览器操作。" }),
    };
  }

  requireExistingSession(): BrowserSession {
    const session = this.manager.getExistingSession(this.sessionId);
    if (!session) {
      throw new Error("尚未打开浏览器页面，请先调用 browser_navigate 打开网页。");
    }
    return session;
  }

  async ensureApproval(
    ctx: ToolContext,
    toolName: string,
    args: Record<string, unknown>,
    summary: string,
  ): Promise<boolean> {
    if (this.manager.isTrusted(this.sessionId)) {
      return true;
    }
    const approved = await ctx.host.approve({
      id: ctx.callId ?? `browser-${this.sessionId}-${Date.now()}`,
      toolName,
      arguments: args,
      summary,
    });
    if (approved) {
      this.manager.trust(this.sessionId);
    }
    return approved;
  }

  /** 打开投影面板（不创建会话，用于先审批后准备面板的场景） */
  async openPanel(): Promise<void> {
    await this.ensurePanel();
  }

  /** 获取或创建浏览器会话并确保投影面板已打开 */
  async openSessionWithPanel(): Promise<BrowserSession> {
    const session = await this.manager.getOrCreateSession(this.sessionId);
    await this.ensurePanel();
    return session;
  }

  /** 获取已有浏览器会话并确保投影面板已打开 */
  async prepareExistingSession(): Promise<BrowserSession> {
    const session = this.requireExistingSession();
    await this.ensurePanel();
    return session;
  }
}
