import type * as vscode from "vscode";
import type { SiwcStatus } from "@native-agent/llm";
import type { SiwcStatusInfo } from "@native-agent/protocol";
import type { SiwcAuthService } from "../siwc-auth-service";
import type { ModelCatalogService } from "./model-catalog-service";

export interface SiwcServiceOptions {
  auth: SiwcAuthService;
  catalog: ModelCatalogService;
  output: vscode.OutputChannel;
  postStatus(status: SiwcStatusInfo): void;
  notify(level: "info" | "error", message: string): void;
}

/** ChatGPT 订阅（SIWC）账号服务：登录、登出、状态查询与账号模型列表刷新编排 */
export class SiwcService {
  constructor(private readonly options: SiwcServiceOptions) {}

  async getStatusInfo(): Promise<SiwcStatusInfo> {
    try {
      const status = await this.options.auth.getStatus();
      if (status.loggedIn && this.options.catalog.getSiwcModels().length === 0) {
        void this.refreshModels();
      }
      return this.buildStatusInfo(status);
    } catch (error) {
      this.options.output.appendLine(
        `[siwc] 读取登录状态失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return { loggedIn: false, pending: false };
    }
  }

  async login(): Promise<void> {
    try {
      const current = await this.options.auth.getStatus();
      if (!current.loggedIn) {
        await this.postStatus({ ...current, pending: true });
      }
      const status = await this.options.auth.login();
      this.options.output.appendLine(
        `[siwc] 登录完成 email=${status.email ?? "unknown"} planEnabled=${status.planEnabled === true}`,
      );
      this.options.catalog.clearSiwcModels();
      await this.postStatus(status);
      if (!status.planEnabled) {
        this.options.notify(
          "error",
          "已登录 ChatGPT，但授权未包含使用订阅额度的权限（chatgpt.tokens.use.direct）。请在 ChatGPT 设置中允许该应用使用订阅额度后重新登录并同意授权。",
        );
      } else {
        this.options.notify(
          "info",
          `已登录 ChatGPT${status.email ? `：${status.email}` : ""}`,
        );
      }
      void this.refreshModels();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[siwc] 登录失败：${message}`);
      await this.postStatus().catch(() => undefined);
      this.options.notify("error", `ChatGPT 登录失败：${message}`);
    }
  }

  async logout(): Promise<void> {
    try {
      await this.options.auth.logout();
      this.options.catalog.clearSiwcModels();
      this.options.output.appendLine("[siwc] 已退出 ChatGPT 登录");
      await this.postStatus();
      this.options.notify("info", "已退出 ChatGPT 登录");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[siwc] 退出登录失败：${message}`);
      await this.postStatus().catch(() => undefined);
      this.options.notify("error", `退出 ChatGPT 登录失败：${message}`);
    }
  }

  /** 已登录且尚未缓存模型时补拉一次（初始化、切换到订阅来源时调用） */
  async ensureModelsLoaded(): Promise<void> {
    const status = await this.options.auth.getStatus();
    if (status.loggedIn && this.options.catalog.getSiwcModels().length === 0) {
      await this.refreshModels();
    }
  }

  private async postStatus(status?: SiwcStatus): Promise<void> {
    const current = status ?? (await this.options.auth.getStatus());
    this.options.postStatus(this.buildStatusInfo(current));
  }

  private buildStatusInfo(status: SiwcStatus): SiwcStatusInfo {
    const models = this.options.catalog.getSiwcModels();
    return {
      ...status,
      ...(status.loggedIn && models.length > 0
        ? { models: models.map((model) => this.options.catalog.decorateSiwcModel(model)) }
        : {}),
    };
  }

  private async refreshModels(): Promise<void> {
    const ok = await this.options.catalog.refreshSiwcModels();
    if (!ok) {
      return;
    }
    try {
      await this.postStatus();
    } catch (error) {
      this.options.output.appendLine(
        `[siwc] 推送登录状态失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
