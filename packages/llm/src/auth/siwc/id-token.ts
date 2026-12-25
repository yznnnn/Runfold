import * as crypto from "node:crypto";
import { SIWC_ISSUER, SIWC_OPENID_CONFIGURATION_URL } from "./oauth.ts";
import { SiwcAuthError } from "./types.ts";

export interface IdTokenClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nonce?: string;
  sub: string;
  email?: string;
  [key: string]: unknown;
}

type Jwk = crypto.webcrypto.JsonWebKey & { kid?: string; use?: string; alg?: string };

export interface Jwks {
  keys?: Jwk[];
}

export interface VerifyIdTokenParams {
  clientId: string;
  nonce: string;
  issuer?: string;
  nowSeconds?: number;
  fetchImpl?: typeof fetch;
  /** 测试注入：直接提供 JWKS，跳过网络拉取 */
  jwks?: Jwks;
}

const JWKS_URI_TTL_MS = 30 * 60_000;
let cachedJwksUri: { uri: string; expiresAt: number } | undefined;

function decodeBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

function decodeJwt(token: string): {
  header: Record<string, unknown>;
  payload: IdTokenClaims;
  signature: Buffer;
  signedContent: string;
} {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new SiwcAuthError("ID token 格式无效", "invalid_id_token");
  }
  try {
    const header = JSON.parse(decodeBase64Url(parts[0]).toString("utf8")) as Record<
      string,
      unknown
    >;
    const payload = JSON.parse(decodeBase64Url(parts[1]).toString("utf8")) as IdTokenClaims;
    return {
      header,
      payload,
      signature: decodeBase64Url(parts[2]),
      signedContent: `${parts[0]}.${parts[1]}`,
    };
  } catch {
    throw new SiwcAuthError("ID token 解析失败", "invalid_id_token");
  }
}

async function fetchJwks(fetchImpl: typeof fetch): Promise<Jwks> {
  try {
    let jwksUri =
      cachedJwksUri && cachedJwksUri.expiresAt > Date.now() ? cachedJwksUri.uri : undefined;
    if (!jwksUri) {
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
      jwksUri = typeof payload.jwks_uri === "string" ? payload.jwks_uri : undefined;
      if (!jwksUri) {
        throw new SiwcAuthError("OpenAI OIDC 配置缺少 jwks_uri", "invalid_response");
      }
      cachedJwksUri = { uri: jwksUri, expiresAt: Date.now() + JWKS_URI_TTL_MS };
    }
    const response = await fetchImpl(jwksUri, { headers: { Accept: "application/json" } });
    if (!response.ok) {
      throw new SiwcAuthError(`读取 OpenAI JWKS 失败（HTTP ${response.status}）`, "network");
    }
    const payload = (await response.json()) as Jwks;
    if (!Array.isArray(payload.keys)) {
      throw new SiwcAuthError("OpenAI JWKS 响应格式异常", "invalid_response");
    }
    return payload;
  } catch (error) {
    if (error instanceof SiwcAuthError) {
      throw error;
    }
    throw new SiwcAuthError(
      `读取 OpenAI JWKS 失败：${error instanceof Error ? error.message : String(error)}`,
      "network",
    );
  }
}

/**
 * 按官方要求校验 ID token：JWKS 验签（RS256）、iss、aud=签发的 client_id、exp、nonce。
 * 校验通过返回 claims，其中 sub 作为账号身份。
 */
export async function verifyIdToken(
  idToken: string,
  params: VerifyIdTokenParams,
): Promise<IdTokenClaims> {
  const decoded = decodeJwt(idToken);
  if (decoded.header.alg !== "RS256") {
    throw new SiwcAuthError(
      `不支持的 ID token 签名算法：${String(decoded.header.alg ?? "unknown")}`,
      "invalid_id_token",
    );
  }
  const jwks = params.jwks ?? (await fetchJwks(params.fetchImpl ?? fetch));
  const kid = typeof decoded.header.kid === "string" ? decoded.header.kid : undefined;
  const keys = (jwks.keys ?? []).filter(
    (key) => (!kid || key.kid === kid) && (!key.use || key.use === "sig"),
  );
  const candidates = keys.length > 0 ? keys : (jwks.keys ?? []);
  let verified = false;
  for (const jwk of candidates) {
    try {
      const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
      verified = crypto.verify(
        "RSA-SHA256",
        Buffer.from(decoded.signedContent),
        publicKey,
        decoded.signature,
      );
      if (verified) {
        break;
      }
    } catch {
      // 尝试下一个候选密钥
    }
  }
  if (!verified) {
    throw new SiwcAuthError("ID token 签名校验失败", "invalid_id_token");
  }

  const claims = decoded.payload;
  const issuer = params.issuer ?? SIWC_ISSUER;
  if (claims.iss !== issuer) {
    throw new SiwcAuthError("ID token 签发方不匹配", "invalid_id_token");
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(params.clientId)) {
    throw new SiwcAuthError("ID token 受众与签发的 client_id 不匹配", "invalid_id_token");
  }
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) {
    throw new SiwcAuthError("ID token 已过期", "invalid_id_token");
  }
  if (claims.nonce !== params.nonce) {
    throw new SiwcAuthError("ID token nonce 校验失败", "invalid_id_token");
  }
  if (typeof claims.sub !== "string" || !claims.sub) {
    throw new SiwcAuthError("ID token 缺少 sub", "invalid_id_token");
  }
  return claims;
}
