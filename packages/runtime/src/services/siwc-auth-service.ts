import {
  SiwcAuthManager,
  fetchProviderModels,
  type ModelMetadata,
  type SiwcCredentialStorage,
  type SiwcLoginOptions,
  type SiwcStatus,
} from "@runfold/llm";

export interface SiwcAuthServiceOptions {
  credentialStore: SiwcCredentialStorage;
  log: (line: string) => void;
  /** 宿主打开系统浏览器并返回是否成功（由宿主注入具体实现） */
  openExternal(url: string): Promise<boolean>;
  /** 可选：经代理转发的 fetch 实现 */
  fetch?: typeof fetch;
}

/**
 * SIWC 认证服务：封装系统浏览器授权与模型列表拉取；
 * 浏览器打开与凭据存取端口由外部注入，具体 OAuth 流程与 token 生命周期由 @runfold/llm 负责。
 */
export class SiwcAuthService {
  private readonly manager: SiwcAuthManager;

  constructor(private readonly options: SiwcAuthServiceOptions) {
    this.manager = new SiwcAuthManager({
      store: options.credentialStore,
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
        const opened = await this.options.openExternal(url);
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
