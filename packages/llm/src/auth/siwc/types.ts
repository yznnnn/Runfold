export type SiwcAuthErrorCode =
  | "not_logged_in"
  | "login_cancelled"
  | "login_timeout"
  | "state_mismatch"
  | "oauth_error"
  | "exchange_failed"
  | "refresh_failed"
  | "invalid_id_token"
  | "invalid_response"
  | "storage"
  | "network";

export class SiwcAuthError extends Error {
  readonly code: SiwcAuthErrorCode;
  /** OAuth 服务返回的原始错误码（如 access_denied、invalid_grant） */
  readonly oauthCode?: string;

  constructor(message: string, code: SiwcAuthErrorCode, oauthCode?: string) {
    super(message);
    this.name = "SiwcAuthError";
    this.code = code;
    this.oauthCode = oauthCode;
  }
}

/** 已签发的客户端注册信息：登出后保留，用于下次登录复用 client_id 与 id_token_hint */
export interface SiwcRegistration {
  clientId: string;
  email?: string;
  subject?: string;
  idToken?: string;
}

/** 已登录凭据记录：包含短期 access token 与可轮换 refresh token */
export interface SiwcCredentialRecord {
  email?: string;
  issuer: string;
  subject: string;
  clientId: string;
  idToken: string;
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  expiresIn: number;
  /** access token 过期时间（毫秒级 Unix 时间戳） */
  expiresAt: number;
  /** 允许开始刷新的最早时间（毫秒级 Unix 时间戳），来自 token 响应的 earliest_refresh_at */
  earliestRefreshAt?: number;
  scopes: string[];
  /** 是否已获得使用 ChatGPT 订阅额度的权限（chatgpt.tokens.use.direct） */
  planEnabled: boolean;
  savedAt: string;
}

/** siwc.json 的完整结构 */
export interface SiwcStoreData {
  schemaVersion: 1;
  /** 本机持久化标识（urn:uuid:...），作为 OAuth 的 ext_agent_host_id */
  extAgentHostId: string;
  registration?: SiwcRegistration;
  credential?: SiwcCredentialRecord;
}

export interface SiwcStatus {
  loggedIn: boolean;
  pending: boolean;
  email?: string;
  planEnabled?: boolean;
}
