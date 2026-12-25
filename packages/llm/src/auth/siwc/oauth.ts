import * as crypto from "node:crypto";
import { SiwcAuthError } from "./types.ts";

export const SIWC_ISSUER = "https://auth.openai.com";
export const SIWC_AUTHORIZE_ENDPOINT = `${SIWC_ISSUER}/api/accounts/authorize`;
export const SIWC_TOKEN_ENDPOINT = `${SIWC_ISSUER}/api/accounts/oauth/token`;
export const SIWC_OPENID_CONFIGURATION_URL = `${SIWC_ISSUER}/.well-known/openid-configuration`;
export const SIWC_RESOURCE = "https://api.openai.com/v1";
export const SIWC_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const SIWC_AGENT_NAME_HINT = "Native Agent";
export const SIWC_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const SIWC_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  SIWC_PLAN_SCOPE,
] as const;
export const SIWC_REDIRECT_HOST = "127.0.0.1";
export const SIWC_REDIRECT_PATH = "/auth/callback";

export function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64UrlEncode(crypto.randomBytes(48));
  const challenge = base64UrlEncode(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function createRandomToken(bytes = 32): string {
  return base64UrlEncode(crypto.randomBytes(bytes));
}

export interface AuthorizeUrlParams {
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  extAgentHostId: string;
  /** 已有注册的已签发 client_id；缺省走首次动态注册（dynamic_agent_client） */
  clientId?: string;
  idTokenHint?: string;
  loginHint?: string;
}

export function buildAuthorizeUrl(params: AuthorizeUrlParams): string {
  const url = new URL(SIWC_AUTHORIZE_ENDPOINT);
  const query = url.searchParams;
  if (params.clientId) {
    query.set("client_id", params.clientId);
  } else {
    query.set("client_id", SIWC_DYNAMIC_CLIENT_ID);
    query.set("agent_name_hint", SIWC_AGENT_NAME_HINT);
  }
  query.set("ext_agent_host_id", params.extAgentHostId);
  if (params.idTokenHint) {
    query.set("id_token_hint", params.idTokenHint);
  }
  if (params.loginHint) {
    query.set("login_hint", params.loginHint);
  }
  query.set("response_type", "code");
  query.set("redirect_uri", params.redirectUri);
  query.set("scope", SIWC_SCOPES.join(" "));
  query.set("resource", SIWC_RESOURCE);
  query.set("state", params.state);
  query.set("nonce", params.nonce);
  query.set("code_challenge_method", "S256");
  query.set("code_challenge", params.codeChallenge);
  return url.toString();
}

export interface SiwcTokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  earliest_refresh_at?: number;
}

async function readOauthError(
  response: Response,
): Promise<{ code?: string; message?: string }> {
  const text = await response.text().catch(() => "");
  try {
    const payload = JSON.parse(text) as Record<string, unknown>;
    const nested =
      payload.error && typeof payload.error === "object"
        ? (payload.error as Record<string, unknown>)
        : undefined;
    const code =
      typeof payload.error === "string"
        ? payload.error
        : typeof nested?.code === "string"
          ? nested.code
          : typeof payload.code === "string"
            ? payload.code
            : undefined;
    const description =
      typeof payload.error_description === "string"
        ? payload.error_description
        : typeof nested?.message === "string"
          ? nested.message
          : typeof payload.message === "string"
            ? payload.message
            : undefined;
    const message = description ?? (text ? text.slice(0, 300) : undefined);
    return {
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
    };
  } catch {
    return text ? { message: text.slice(0, 300) } : {};
  }
}

async function postTokenForm(
  fields: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<SiwcTokenResponse> {
  let response: Response;
  try {
    response = await fetchImpl(SIWC_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(fields).toString(),
    });
  } catch (error) {
    throw new SiwcAuthError(
      `连接 ChatGPT 登录服务失败：${error instanceof Error ? error.message : String(error)}`,
      "network",
    );
  }
  if (!response.ok) {
    const detail = await readOauthError(response);
    const message = `${detail.message ?? response.statusText ?? "未知错误"}${
      detail.code ? `（${detail.code}）` : ""
    }`;
    throw new SiwcAuthError(
      `ChatGPT 登录服务返回错误（HTTP ${response.status}）：${message}`,
      "exchange_failed",
      detail.code,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new SiwcAuthError("ChatGPT 登录服务返回了无法解析的 JSON", "invalid_response");
  }
  const record =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  if (typeof record.access_token !== "string" || !record.access_token) {
    throw new SiwcAuthError("ChatGPT 登录服务未返回 access_token", "invalid_response");
  }
  return {
    access_token: record.access_token,
    ...(typeof record.refresh_token === "string" && record.refresh_token
      ? { refresh_token: record.refresh_token }
      : {}),
    ...(typeof record.id_token === "string" && record.id_token
      ? { id_token: record.id_token }
      : {}),
    ...(typeof record.token_type === "string" ? { token_type: record.token_type } : {}),
    ...(typeof record.expires_in === "number" ? { expires_in: record.expires_in } : {}),
    ...(typeof record.scope === "string" ? { scope: record.scope } : {}),
    ...(typeof record.earliest_refresh_at === "number"
      ? { earliest_refresh_at: record.earliest_refresh_at }
      : {}),
  };
}

export async function exchangeAuthorizationCode(params: {
  clientId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<SiwcTokenResponse> {
  return postTokenForm(
    {
      grant_type: "authorization_code",
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      resource: SIWC_RESOURCE,
    },
    params.fetchImpl ?? fetch,
  );
}

export async function refreshAccessToken(params: {
  clientId: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<SiwcTokenResponse> {
  return postTokenForm(
    {
      grant_type: "refresh_token",
      client_id: params.clientId,
      refresh_token: params.refreshToken,
      resource: SIWC_RESOURCE,
    },
    params.fetchImpl ?? fetch,
  );
}

export async function revokeRefreshToken(params: {
  clientId: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
  revocationEndpoint?: string;
}): Promise<void> {
  const fetchImpl = params.fetchImpl ?? fetch;
  let endpoint = params.revocationEndpoint;
  if (!endpoint) {
    const response = await fetchImpl(SIWC_OPENID_CONFIGURATION_URL, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      throw new SiwcAuthError(
        `读取 OpenAI OIDC 配置失败（HTTP ${response.status}）`,
        "network",
      );
    }
    const payload = (await response.json()) as Record<string, unknown>;
    endpoint =
      typeof payload.revocation_endpoint === "string"
        ? payload.revocation_endpoint
        : undefined;
    if (!endpoint) {
      throw new SiwcAuthError("OpenAI OIDC 配置缺少 revocation_endpoint", "invalid_response");
    }
  }
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: params.refreshToken,
      token_type_hint: "refresh_token",
      client_id: params.clientId,
    }).toString(),
  });
  if (!response.ok) {
    throw new SiwcAuthError(
      `撤销 ChatGPT 登录会话失败（HTTP ${response.status}）`,
      "network",
    );
  }
}
