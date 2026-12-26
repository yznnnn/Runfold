import * as path from "node:path";
import * as vscode from "vscode";
import {
  SiwcAuthManager,
  fetchProviderModels,
  type ModelMetadata,
  type SiwcLoginOptions,
  type SiwcStatus,
} from "@native-agent/llm";

export interface SiwcAuthServiceOptions {
  dataDir: string;
  log: (line: string) => void;
  /** 可选：经代理转发的 fetch 实现 */
  fetch?: typeof fetch;
}

/**
 * 宿主侧 SIWC 认证服务：封装凭据存储路径、系统浏览器授权与模型列表拉取，
 * 具体的 OAuth 流程与 token 生命周期由 @native-agent/llm 的 SiwcAuthManager 负责。
 */
export class SiwcAuthService {
  private readonly manager: SiwcAuthManager;

  constructor(private readonly options: SiwcAuthServiceOptions) {
    this.manager = new SiwcAuthManager({
      filePath: path.join(options.dataDir, "siwc.json"),
      log: (line) => options.log(line),
      ...(options.fetch ? { fetchImpl: options.fetch } : {}),
    });
  }

  getStatus(): Promise<SiwcStatus> {
    return this.manager.getStatus();
  }

  login(timeoutMs?: number): Promise<SiwcStatus> {
    const loginOptions: SiwcLoginOptions = {
      timeoutMs,
      onAuthorizeUrl: async (url) => {
        this.options.log("[siwc] 已在系统浏览器打开 ChatGPT 授权页");
        const opened = await vscode.env.openExternal(vscode.Uri.parse(url));
        if (!opened) {
          throw new Error("无法打开系统浏览器，请检查运行环境后重试");
        }
      },
    };
    return this.manager.login(loginOptions);
  }

  async logout(): Promise<SiwcStatus> {
    await this.manager.logout();
    return this.manager.getStatus();
  }

  getAccessToken(): Promise<string> {
    return this.manager.getAccessToken();
  }

  /** 提供给模型适配器的动态令牌回调（每次请求前取有效 access token，必要时自动刷新） */
  readonly tokenProvider = (): Promise<string> => this.manager.getAccessToken();

  async listModels(baseUrl: string): Promise<ModelMetadata[]> {
    const token = await this.manager.getAccessToken();
    return fetchProviderModels(
      { provider: "openai-siwc", baseUrl },
      token,
      this.options.fetch ? { fetchImpl: this.options.fetch } : undefined,
    );
  }
}
