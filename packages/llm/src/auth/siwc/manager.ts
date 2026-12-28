import { randomUUID } from "node:crypto";
import { startCallbackServer, type SiwcCallbackServer } from "./callback-server.ts";
import { verifyIdToken, type IdTokenClaims } from "./id-token.ts";
import {
  SIWC_ISSUER,
  SIWC_PLAN_SCOPE,
  buildAuthorizeUrl,
  createPkcePair,
  createRandomToken,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeRefreshToken,
  type SiwcTokenResponse,
} from "./oauth.ts";
import { SiwcCredentialStore, type SiwcCredentialStorage } from "./store.ts";
import {
  SiwcAuthError,
  type SiwcCredentialRecord,
  type SiwcRegistration,
  type SiwcStatus,
  type SiwcStoreData,
} from "./types.ts";

/** access token 过期前提前刷新的时间窗口 */
const REFRESH_SKEW_MS = 5 * 60_000;
const CALLBACK_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_EXPIRES_IN_SECONDS = 3600;

/** 刷新令牌已不可用时需要清理本地凭据的错误码 */
const UNUSABLE_REFRESH_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export interface SiwcLoginOptions {
  /** 宿主在系统浏览器中打开授权页 */
  onAuthorizeUrl: (url: string) => Promise<void> | void;
  timeoutMs?: number;
}

export interface SiwcAuthManagerOptions {
  /** 凭据文件路径（宿主未注入 store 时使用，如 <globalStorageUri>/siwc.json） */
  filePath?: string;
  /** 宿主注入的凭据存储（如统一 settings.json 的 secrets.siwc 域），优先于 filePath */
  store?: SiwcCredentialStorage;
  fetchImpl?: typeof fetch;
  /** 测试注入：替换 ID token 校验实现 */
  verifyIdToken?: (
    idToken: string,
    params: { clientId: string; nonce: string },
  ) => Promise<IdTokenClaims>;
  /** 测试注入：替换本机回调服务创建 */
  createCallbackServer?: (options?: { timeoutMs?: number }) => Promise<SiwcCallbackServer>;
  log?: (line: string) => void;
  now?: () => number;
}

function parseScopes(scope: string | undefined): string[] {
  return scope ? scope.split(/\s+/).filter(Boolean) : [];
}

/**
 * SIWC 登录与令牌管理器（单账号）：
 * 负责动态注册/重新授权、本机 loopback 回调、code 兑换、ID token 校验、
 * 短期 access token 自动刷新（串行锁 + refresh token 轮换落盘）以及登出吊销。
 */
export class SiwcAuthManager {
  private readonly store: SiwcCredentialStorage;
  private data?: SiwcStoreData;
  private loading?: Promise<SiwcStoreData>;
  private pendingLogin?: Promise<SiwcStatus>;
  private refreshPromise?: Promise<string>;

  constructor(private readonly options: SiwcAuthManagerOptions) {
    if (options.store) {
      this.store = options.store;
    } else if (options.filePath) {
      this.store = new SiwcCredentialStore(options.filePath);
    } else {
      throw new SiwcAuthError("缺少 SIWC 凭据存储配置", "storage");
    }
  }

  private get now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  private async loadData(): Promise<SiwcStoreData> {
    if (this.data) {
      return this.data;
    }
    if (!this.loading) {
      this.loading = (async () => {
        const stored = await this.store.read();
        this.data = stored ?? { schemaVersion: 1, extAgentHostId: "" };
        return this.data;
      })().finally(() => {
        this.loading = undefined;
      });
    }
    return this.loading;
  }

  private async persist(data: SiwcStoreData): Promise<void> {
    await this.store.write(data);
    this.data = data;
  }

  private ensureHostId(data: SiwcStoreData): string {
    if (!data.extAgentHostId) {
      data.extAgentHostId = `urn:uuid:${randomUUID()}`;
    }
    return data.extAgentHostId;
  }

  private statusFromData(data: SiwcStoreData, pending: boolean): SiwcStatus {
    const credential = data.credential;
    const email = credential?.email ?? data.registration?.email;
    return {
      loggedIn: Boolean(credential),
      pending,
      ...(email ? { email } : {}),
      ...(credential ? { planEnabled: credential.planEnabled } : {}),
    };
  }

  async getStatus(): Promise<SiwcStatus> {
    const data = await this.loadData();
    return this.statusFromData(data, Boolean(this.pendingLogin));
  }

  /**
   * 发起 ChatGPT 登录授权。
   * 首次使用 dynamic_agent_client 动态注册；已注册账号复用签发的 client_id 与账号提示。
   * 同一时刻只允许一个登录流程，重复调用复用进行中的结果。
   */
  async login(options: SiwcLoginOptions): Promise<SiwcStatus> {
    if (this.pendingLogin) {
      return this.pendingLogin;
    }
    const task = this.performLogin(options);
    this.pendingLogin = task;
    try {
      return await task;
    } finally {
      if (this.pendingLogin === task) {
        this.pendingLogin = undefined;
      }
    }
  }

  private async performLogin(options: SiwcLoginOptions): Promise<SiwcStatus> {
    const data = await this.loadData();
    const hostId = this.ensureHostId(data);
    const existingCredential = data.credential;
    const existingRegistration = data.registration;
    const clientId = existingRegistration?.clientId ?? existingCredential?.clientId;
    const idTokenHint = existingRegistration?.idToken ?? existingCredential?.idToken;
    const loginHint = existingRegistration?.email ?? existingCredential?.email;

    const state = createRandomToken();
    const nonce = createRandomToken();
    const pkce = createPkcePair();
    const timeoutMs = options.timeoutMs ?? CALLBACK_TIMEOUT_MS;
    const server = await (this.options.createCallbackServer
      ? this.options.createCallbackServer({ timeoutMs })
      : startCallbackServer({ preferredPort: 1455 }));
    try {
      const authorizeUrl = buildAuthorizeUrl({
        redirectUri: server.redirectUri,
        state,
        nonce,
        codeChallenge: pkce.challenge,
        extAgentHostId: hostId,
        ...(clientId ? { clientId } : {}),
        ...(idTokenHint ? { idTokenHint } : {}),
        ...(loginHint ? { loginHint } : {}),
      });
      await options.onAuthorizeUrl(authorizeUrl);
      const callback = await server.waitForCallback({ timeoutMs });
      if (callback.state !== state) {
        throw new SiwcAuthError("ChatGPT 登录回调 state 校验失败", "state_mismatch");
      }

      let issuedClientId: string;
      if (clientId) {
        if (callback.clientId && callback.clientId !== clientId) {
          throw new SiwcAuthError(
            "ChatGPT 登录回调返回了与已保存注册不一致的 client_id",
            "oauth_error",
          );
        }
        issuedClientId = clientId;
      } else {
        if (!callback.clientId) {
          throw new SiwcAuthError(
            "ChatGPT 首次授权回调未返回已签发的 client_id，注册未完成",
            "oauth_error",
          );
        }
        issuedClientId = callback.clientId;
      }

      const token = await exchangeAuthorizationCode({
        clientId: issuedClientId,
        code: callback.code,
        codeVerifier: pkce.verifier,
        redirectUri: server.redirectUri,
        fetchImpl: this.fetchImpl,
      });
      if (!token.id_token) {
        throw new SiwcAuthError("ChatGPT 登录响应缺少 id_token", "invalid_id_token");
      }
      const claims = await this.verifyIdToken(token.id_token, {
        clientId: issuedClientId,
        nonce,
      });
      if (existingCredential && existingCredential.subject !== claims.sub) {
        throw new SiwcAuthError(
          "授权账号与当前保存的 ChatGPT 账号不一致，请先退出登录后再切换账号",
          "oauth_error",
        );
      }
      if (!token.refresh_token) {
        throw new SiwcAuthError(
          "ChatGPT 登录响应缺少 refresh_token，请确认授权包含 offline_access",
          "oauth_error",
        );
      }

      const scopes = parseScopes(token.scope);
      const planEnabled = scopes.includes(SIWC_PLAN_SCOPE);
      const now = this.now;
      const expiresIn =
        typeof token.expires_in === "number" && token.expires_in > 0
          ? token.expires_in
          : DEFAULT_EXPIRES_IN_SECONDS;
      const email =
        typeof claims.email === "string" && claims.email ? claims.email : loginHint;
      const credential: SiwcCredentialRecord = {
        ...(email ? { email } : {}),
        issuer: typeof claims.iss === "string" ? claims.iss : SIWC_ISSUER,
        subject: claims.sub,
        clientId: issuedClientId,
        idToken: token.id_token,
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        tokenType: token.token_type ?? "Bearer",
        expiresIn,
        expiresAt: now + expiresIn * 1000,
        ...(typeof token.earliest_refresh_at === "number"
          ? { earliestRefreshAt: token.earliest_refresh_at * 1000 }
          : {}),
        scopes,
        planEnabled,
        savedAt: new Date(now).toISOString(),
      };
      const registration: SiwcRegistration = {
        clientId: issuedClientId,
        ...(email ? { email } : {}),
        subject: claims.sub,
        idToken: token.id_token,
      };
      const nextData: SiwcStoreData = {
        schemaVersion: 1,
        extAgentHostId: hostId,
        registration,
        credential,
      };
      await this.persist(nextData);
      this.log(
        `[siwc] 已登录 ChatGPT${email ? `：${email}` : ""}${
          planEnabled ? "" : "（未获得订阅额度权限 chatgpt.tokens.use.direct）"
        }`,
      );
      return this.statusFromData(nextData, false);
    } finally {
      server.close();
    }
  }

  private async verifyIdToken(
    idToken: string,
    params: { clientId: string; nonce: string },
  ): Promise<IdTokenClaims> {
    if (this.options.verifyIdToken) {
      return this.options.verifyIdToken(idToken, params);
    }
    return verifyIdToken(idToken, {
      clientId: params.clientId,
      nonce: params.nonce,
      fetchImpl: this.fetchImpl,
      nowSeconds: Math.floor(this.now / 1000),
    });
  }

  /** 获取可用于 API 请求的 access token；临近过期时自动刷新 */
  async getAccessToken(): Promise<string> {
    const data = await this.loadData();
    const credential = data.credential;
    if (!credential) {
      throw new SiwcAuthError("尚未登录 ChatGPT，请先在设置中完成 ChatGPT 登录", "not_logged_in");
    }
    const now = this.now;
    const earliest = credential.earliestRefreshAt;
    const refreshAllowed = earliest === undefined || now >= earliest;
    if (now + REFRESH_SKEW_MS < credential.expiresAt || !refreshAllowed) {
      return credential.accessToken;
    }
    return this.refreshAccessToken(data, credential);
  }

  private refreshAccessToken(
    data: SiwcStoreData,
    credential: SiwcCredentialRecord,
  ): Promise<string> {
    if (!this.refreshPromise) {
      const task = this.performRefresh(data, credential);
      this.refreshPromise = task;
      // 清理进行中的引用，同时吞掉附加监听的拒绝避免未处理告警（原 promise 仍会向调用方拒绝）
      void task
        .finally(() => {
          if (this.refreshPromise === task) {
            this.refreshPromise = undefined;
          }
        })
        .catch(() => undefined);
    }
    return this.refreshPromise;
  }

  private async performRefresh(
    data: SiwcStoreData,
    credential: SiwcCredentialRecord,
  ): Promise<string> {
    let token: SiwcTokenResponse;
    try {
      token = await refreshAccessToken({
        clientId: credential.clientId,
        refreshToken: credential.refreshToken,
        fetchImpl: this.fetchImpl,
      });
    } catch (error) {
      if (
        error instanceof SiwcAuthError &&
        error.oauthCode &&
        UNUSABLE_REFRESH_CODES.has(error.oauthCode)
      ) {
        await this.dropCredential(data, credential);
        throw new SiwcAuthError(
          "ChatGPT 登录已失效，请重新登录",
          "refresh_failed",
          error.oauthCode,
        );
      }
      if (error instanceof SiwcAuthError) {
        throw error;
      }
      throw new SiwcAuthError(
        `刷新 ChatGPT 登录令牌失败：${error instanceof Error ? error.message : String(error)}`,
        "refresh_failed",
      );
    }

    const latestData = this.data ?? data;
    const latest = latestData.credential ?? credential;
    const now = this.now;
    const expiresIn =
      typeof token.expires_in === "number" && token.expires_in > 0
        ? token.expires_in
        : latest.expiresIn || DEFAULT_EXPIRES_IN_SECONDS;
    const scopes = token.scope ? parseScopes(token.scope) : latest.scopes;
    const updated: SiwcCredentialRecord = {
      ...latest,
      accessToken: token.access_token,
      // 官方每次刷新都会返回轮换后的 refresh token，整体替换落盘
      refreshToken: token.refresh_token ?? latest.refreshToken,
      idToken: token.id_token ?? latest.idToken,
      tokenType: token.token_type ?? latest.tokenType,
      expiresIn,
      expiresAt: now + expiresIn * 1000,
      ...(typeof token.earliest_refresh_at === "number"
        ? { earliestRefreshAt: token.earliest_refresh_at * 1000 }
        : {}),
      scopes,
      planEnabled: scopes.includes(SIWC_PLAN_SCOPE),
      savedAt: new Date(now).toISOString(),
    };
    const registration: SiwcRegistration = {
      clientId: updated.clientId,
      ...(updated.email ? { email: updated.email } : {}),
      subject: updated.subject,
      idToken: updated.idToken,
    };
    await this.persist({
      schemaVersion: 1,
      extAgentHostId: latestData.extAgentHostId,
      registration,
      credential: updated,
    });
    this.log("[siwc] 已刷新 ChatGPT 访问令牌");
    return updated.accessToken;
  }

  /** 清理不可用凭据，保留账号注册信息与 host id 以便重新登录 */
  private async dropCredential(
    data: SiwcStoreData,
    credential: SiwcCredentialRecord,
  ): Promise<void> {
    const registration: SiwcRegistration = {
      clientId: credential.clientId,
      ...(credential.email ? { email: credential.email } : {}),
      subject: credential.subject,
      idToken: credential.idToken,
    };
    await this.persist({
      schemaVersion: 1,
      extAgentHostId: data.extAgentHostId,
      registration,
    });
  }

  /** 登出：尽力在服务端吊销 refresh token，然后清理本地 token，保留 client 注册与 host id */
  async logout(): Promise<void> {
    const data = await this.loadData();
    const credential = data.credential;
    if (!credential) {
      return;
    }
    try {
      await revokeRefreshToken({
        clientId: credential.clientId,
        refreshToken: credential.refreshToken,
        fetchImpl: this.fetchImpl,
      });
      this.log("[siwc] 已在服务端撤销 ChatGPT 登录会话");
    } catch (error) {
      this.log(
        `[siwc] 撤销远程会话失败，仅清理本地凭据：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    await this.dropCredential(data, credential);
    this.log("[siwc] 已退出 ChatGPT 登录");
  }
}
