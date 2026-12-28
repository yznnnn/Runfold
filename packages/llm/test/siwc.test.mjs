import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  SIWC_OPENID_CONFIGURATION_URL,
  SIWC_TOKEN_ENDPOINT,
  SiwcAuthError,
  SiwcAuthManager,
  SiwcCredentialStore,
  normalizeSiwcStoreData,
  buildAuthorizeUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  refreshAccessToken,
  startCallbackServer,
  verifyIdToken,
} from "../src/auth/siwc/index.ts";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function tempFilePath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-siwc-"));
  return {
    dir,
    filePath: path.join(dir, "siwc.json"),
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

const ALL_SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

test("授权 URL：首次动态注册与复登参数差异", () => {
  const initial = new URL(
    buildAuthorizeUrl({
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      state: "state-1",
      nonce: "nonce-1",
      codeChallenge: "challenge-1",
      extAgentHostId: "urn:uuid:host-1",
    }),
  );
  assert.equal(initial.origin + initial.pathname, "https://auth.openai.com/api/accounts/authorize");
  assert.equal(initial.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(initial.searchParams.get("agent_name_hint"), "Runfold");
  assert.equal(initial.searchParams.get("ext_agent_host_id"), "urn:uuid:host-1");
  assert.equal(initial.searchParams.get("response_type"), "code");
  assert.equal(initial.searchParams.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");
  assert.equal(initial.searchParams.get("scope"), ALL_SCOPES);
  assert.equal(initial.searchParams.get("resource"), "https://api.openai.com/v1");
  assert.equal(initial.searchParams.get("state"), "state-1");
  assert.equal(initial.searchParams.get("nonce"), "nonce-1");
  assert.equal(initial.searchParams.get("code_challenge_method"), "S256");
  assert.equal(initial.searchParams.get("code_challenge"), "challenge-1");
  assert.equal(initial.searchParams.has("id_token_hint"), false);
  assert.equal(initial.searchParams.has("login_hint"), false);

  const returning = new URL(
    buildAuthorizeUrl({
      redirectUri: "http://127.0.0.1:54321/auth/callback",
      state: "state-2",
      nonce: "nonce-2",
      codeChallenge: "challenge-2",
      extAgentHostId: "urn:uuid:host-1",
      clientId: "oaiapp_existing",
      idTokenHint: "id-token-hint",
      loginHint: "user@example.com",
    }),
  );
  assert.equal(returning.searchParams.get("client_id"), "oaiapp_existing");
  assert.equal(returning.searchParams.has("agent_name_hint"), false);
  assert.equal(returning.searchParams.get("id_token_hint"), "id-token-hint");
  assert.equal(returning.searchParams.get("login_hint"), "user@example.com");
  assert.equal(returning.searchParams.get("ext_agent_host_id"), "urn:uuid:host-1");
});

test("PKCE：S256 challenge 与 verifier 匹配且为无填充 base64url", () => {
  const pair = createPkcePair();
  assert.match(pair.verifier, /^[A-Za-z0-9_-]+$/);
  assert.match(pair.challenge, /^[A-Za-z0-9_-]+$/);
  const expected = crypto.createHash("sha256").update(pair.verifier).digest("base64url");
  assert.equal(pair.challenge, expected);
  const other = createPkcePair();
  assert.notEqual(pair.verifier, other.verifier);
});

test("OAuth 令牌端点：code 兑换、refresh 轮换与 invalid_grant 错误码", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = new URLSearchParams(String(init.body));
    calls.push({ url: String(url), body, contentType: new Headers(init.headers).get("content-type") });
    if (body.get("grant_type") === "refresh_token" && body.get("refresh_token") === "bad") {
      return jsonResponse({ error: "invalid_grant", error_description: "refresh token expired" }, 400);
    }
    return jsonResponse({
      access_token: "at-1",
      refresh_token: "rt-1",
      id_token: "id-1",
      token_type: "Bearer",
      expires_in: 3600,
      scope: ALL_SCOPES,
      earliest_refresh_at: 1_799_990_000,
    });
  };

  const exchanged = await exchangeAuthorizationCode({
    clientId: "oaiapp_test",
    code: "code-1",
    codeVerifier: "verifier-1",
    redirectUri: "http://127.0.0.1:1455/auth/callback",
    fetchImpl,
  });
  assert.equal(exchanged.access_token, "at-1");
  assert.equal(exchanged.refresh_token, "rt-1");
  assert.equal(exchanged.id_token, "id-1");
  assert.equal(exchanged.expires_in, 3600);
  assert.equal(exchanged.earliest_refresh_at, 1_799_990_000);
  assert.equal(calls[0].url, SIWC_TOKEN_ENDPOINT);
  assert.equal(calls[0].contentType, "application/x-www-form-urlencoded");
  assert.equal(calls[0].body.get("grant_type"), "authorization_code");
  assert.equal(calls[0].body.get("client_id"), "oaiapp_test");
  assert.equal(calls[0].body.get("code"), "code-1");
  assert.equal(calls[0].body.get("code_verifier"), "verifier-1");
  assert.equal(calls[0].body.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");
  assert.equal(calls[0].body.get("resource"), "https://api.openai.com/v1");

  const refreshed = await refreshAccessToken({
    clientId: "oaiapp_test",
    refreshToken: "rt-1",
    fetchImpl,
  });
  assert.equal(refreshed.access_token, "at-1");
  assert.equal(calls[1].body.get("grant_type"), "refresh_token");
  assert.equal(calls[1].body.get("client_id"), "oaiapp_test");
  assert.equal(calls[1].body.get("refresh_token"), "rt-1");
  assert.equal(calls[1].body.get("resource"), "https://api.openai.com/v1");
  assert.equal(calls[1].body.has("scope"), false);

  await assert.rejects(
    () => refreshAccessToken({ clientId: "oaiapp_test", refreshToken: "bad", fetchImpl }),
    (error) =>
      error instanceof SiwcAuthError &&
      error.code === "exchange_failed" &&
      error.oauthCode === "invalid_grant" &&
      error.message.includes("refresh token expired"),
  );
});

test("ID token 校验：JWKS 验签、iss/aud/exp/nonce", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "key-1",
    use: "sig",
    alg: "RS256",
  };
  const nowSeconds = 1_800_000_000;
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signToken = (payload, key = privateKey) => {
    const signedContent = `${encode({ alg: "RS256", kid: "key-1", typ: "JWT" })}.${encode(payload)}`;
    const signature = crypto.sign("RSA-SHA256", Buffer.from(signedContent), key).toString("base64url");
    return `${signedContent}.${signature}`;
  };
  const baseClaims = {
    iss: "https://auth.openai.com",
    aud: "oaiapp_test",
    sub: "user_1",
    nonce: "nonce-1",
    email: "user@example.com",
    exp: nowSeconds + 3600,
    iat: nowSeconds,
  };

  const claims = await verifyIdToken(signToken(baseClaims), {
    clientId: "oaiapp_test",
    nonce: "nonce-1",
    nowSeconds,
    jwks: { keys: [jwk] },
  });
  assert.equal(claims.sub, "user_1");
  assert.equal(claims.email, "user@example.com");

  await assert.rejects(
    () =>
      verifyIdToken(signToken(baseClaims), {
        clientId: "oaiapp_test",
        nonce: "wrong-nonce",
        nowSeconds,
        jwks: { keys: [jwk] },
      }),
    (error) => error instanceof SiwcAuthError && error.code === "invalid_id_token",
  );
  await assert.rejects(
    () =>
      verifyIdToken(signToken(baseClaims), {
        clientId: "oaiapp_other",
        nonce: "nonce-1",
        nowSeconds,
        jwks: { keys: [jwk] },
      }),
    (error) => error instanceof SiwcAuthError && error.code === "invalid_id_token",
  );
  await assert.rejects(
    () =>
      verifyIdToken(signToken({ ...baseClaims, exp: nowSeconds - 1 }), {
        clientId: "oaiapp_test",
        nonce: "nonce-1",
        nowSeconds,
        jwks: { keys: [jwk] },
      }),
    (error) => error instanceof SiwcAuthError && error.code === "invalid_id_token",
  );
  const forgedKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  await assert.rejects(
    () =>
      verifyIdToken(signToken(baseClaims, forgedKey), {
        clientId: "oaiapp_test",
        nonce: "nonce-1",
        nowSeconds,
        jwks: { keys: [jwk] },
      }),
    /签名校验失败/,
  );
});

test("凭据存储：原子读写、损坏文件按未登录处理", async () => {
  const temp = await tempFilePath();
  try {
    const store = new SiwcCredentialStore(temp.filePath);
    assert.equal(await store.read(), undefined);

    const data = {
      schemaVersion: 1,
      extAgentHostId: "urn:uuid:host-1",
      registration: { clientId: "oaiapp_test", email: "user@example.com" },
      credential: {
        email: "user@example.com",
        issuer: "https://auth.openai.com",
        subject: "user_1",
        clientId: "oaiapp_test",
        idToken: "id-1",
        accessToken: "at-1",
        refreshToken: "rt-1",
        tokenType: "Bearer",
        expiresIn: 3600,
        expiresAt: 1_800_003_600_000,
        scopes: ["openid", "chatgpt.tokens.use.direct"],
        planEnabled: true,
        savedAt: new Date(1_800_000_000_000).toISOString(),
      },
    };
    await store.write(data);
    assert.deepEqual(await store.read(), data);
    assert.deepEqual(normalizeSiwcStoreData(data), data);
    assert.equal(normalizeSiwcStoreData({ extAgentHostId: "" }), undefined);

    await fs.writeFile(temp.filePath, "not-json", "utf8");
    assert.equal(await store.read(), undefined);
  } finally {
    await temp.cleanup();
  }
});

test("本机 loopback 回调服务：路径校验、结果解析与拒绝授权", async () => {
  const server = await startCallbackServer({ preferredPort: 0 });
  try {
    assert.match(server.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    const notFound = await fetch(server.redirectUri.replace("/auth/callback", "/other"));
    assert.equal(notFound.status, 404);
    await notFound.text();

    const waiting = server.waitForCallback({ timeoutMs: 5000 });
    const response = await fetch(`${server.redirectUri}?code=abc&state=st-1&client_id=oaiapp_x&scope=openid+profile`);
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(await waiting, {
      code: "abc",
      state: "st-1",
      clientId: "oaiapp_x",
      scope: "openid profile",
    });
  } finally {
    server.close();
  }

  const deniedServer = await startCallbackServer({ preferredPort: 0 });
  try {
    const waiting = deniedServer.waitForCallback({ timeoutMs: 5000 });
    // 先挂上拒绝断言，避免回调先到达时产生未处理拒绝告警
    const assertion = assert.rejects(
      waiting,
      (error) => error instanceof SiwcAuthError && error.code === "login_cancelled",
    );
    await fetch(`${deniedServer.redirectUri}?error=access_denied&error_description=user+denied`).then((res) =>
      res.text(),
    );
    await assertion;
  } finally {
    deniedServer.close();
  }
});

function createFakeCallbackServer() {
  const pending = [];
  const queued = [];
  let closeCount = 0;
  return {
    server: {
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      port: 1455,
      close() {
        closeCount += 1;
      },
      waitForCallback() {
        if (queued.length > 0) {
          return Promise.resolve(queued.shift());
        }
        return new Promise((resolve) => pending.push(resolve));
      },
    },
    resolve(result) {
      if (pending.length > 0) {
        pending.shift()(result);
      } else {
        queued.push(result);
      }
    },
    closeCount: () => closeCount,
  };
}

test("登录 → 自动刷新（串行轮换落盘）→ 登出吊销 → 复用注册再次登录", async () => {
  const temp = await tempFilePath();
  try {
    let nowMs = 1_800_000_000_000;
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      if (target === SIWC_OPENID_CONFIGURATION_URL) {
        return jsonResponse({
          revocation_endpoint: "https://auth.openai.com/api/accounts/oauth/revoke",
        });
      }
      if (target === "https://auth.openai.com/api/accounts/oauth/revoke") {
        calls.push({ kind: "revoke", body: new URLSearchParams(String(init.body)) });
        return new Response("", { status: 200 });
      }
      const body = new URLSearchParams(String(init.body));
      const kind = body.get("grant_type");
      calls.push({ kind, url: target, body });
      if (kind === "authorization_code") {
        return jsonResponse({
          access_token: "at1",
          refresh_token: "rt1",
          id_token: "id-token-1",
          token_type: "Bearer",
          expires_in: 3600,
          scope: ALL_SCOPES,
        });
      }
      if (kind === "refresh_token") {
        const refreshCount = calls.filter((call) => call.kind === "refresh_token").length;
        return jsonResponse({
          access_token: `at${refreshCount + 1}`,
          refresh_token: `rt${refreshCount + 1}`,
          id_token: `id-token-${refreshCount + 1}`,
          token_type: "Bearer",
          expires_in: 3600,
          scope: ALL_SCOPES,
        });
      }
      throw new Error(`unexpected request: ${target}`);
    };

    let expectedNonce = "";
    const authorizeParams = [];
    const fake = createFakeCallbackServer();
    const manager = new SiwcAuthManager({
      filePath: temp.filePath,
      now: () => nowMs,
      fetchImpl,
      createCallbackServer: async () => fake.server,
      verifyIdToken: async (idToken, params) => {
        assert.equal(params.clientId, "oaiapp_test");
        assert.equal(params.nonce, expectedNonce);
        assert.equal(idToken.startsWith("id-token-"), true);
        return {
          iss: "https://auth.openai.com",
          aud: params.clientId,
          sub: "user_1",
          exp: Math.floor(nowMs / 1000) + 3600,
          nonce: params.nonce,
          email: "user@example.com",
        };
      },
    });

    const loginStatus = await manager.login({
      onAuthorizeUrl: (url) => {
        const params = new URL(url).searchParams;
        authorizeParams.push(params);
        expectedNonce = params.get("nonce");
        fake.resolve({
          code: "code-1",
          state: params.get("state"),
          clientId: "oaiapp_test",
          scope: ALL_SCOPES,
        });
      },
    });

    assert.deepEqual(loginStatus, {
      loggedIn: true,
      pending: false,
      email: "user@example.com",
      planEnabled: true,
    });
    assert.equal(fake.closeCount(), 1);

    const first = authorizeParams[0];
    assert.equal(first.get("client_id"), "dynamic_agent_client");
    assert.equal(first.get("agent_name_hint"), "Runfold");
    assert.match(first.get("ext_agent_host_id"), /^urn:uuid:[0-9a-f-]{36}$/i);
    assert.equal(first.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");
    const exchange = calls.find((call) => call.kind === "authorization_code");
    assert.equal(exchange.url, SIWC_TOKEN_ENDPOINT);
    assert.equal(exchange.body.get("client_id"), "oaiapp_test");
    assert.equal(exchange.body.get("code"), "code-1");
    assert.equal(exchange.body.get("code_verifier").length > 20, true);
    assert.equal(exchange.body.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");

    const stored = JSON.parse(await fs.readFile(temp.filePath, "utf8"));
    assert.equal(stored.extAgentHostId, first.get("ext_agent_host_id"));
    assert.equal(stored.registration.clientId, "oaiapp_test");
    assert.equal(stored.credential.accessToken, "at1");
    assert.equal(stored.credential.refreshToken, "rt1");
    assert.equal(stored.credential.planEnabled, true);
    assert.equal(stored.credential.expiresAt, nowMs + 3600 * 1000);

    assert.equal(await manager.getAccessToken(), "at1");

    // 进入过期前 5 分钟窗口：并发调用只触发一次刷新，轮换后的 refresh token 整体落盘
    nowMs += (3600 - 60) * 1000;
    const [tokenA, tokenB] = await Promise.all([
      manager.getAccessToken(),
      manager.getAccessToken(),
    ]);
    assert.equal(tokenA, "at2");
    assert.equal(tokenB, "at2");
    const refreshCalls = calls.filter((call) => call.kind === "refresh_token");
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].body.get("client_id"), "oaiapp_test");
    assert.equal(refreshCalls[0].body.get("refresh_token"), "rt1");
    assert.equal(refreshCalls[0].body.get("scope"), null);
    assert.equal(refreshCalls[0].body.get("resource"), "https://api.openai.com/v1");
    const refreshed = JSON.parse(await fs.readFile(temp.filePath, "utf8"));
    assert.equal(refreshed.credential.accessToken, "at2");
    assert.equal(refreshed.credential.refreshToken, "rt2");
    assert.equal(refreshed.registration.idToken, "id-token-2");

    await manager.logout();
    const revoked = calls.find((call) => call.kind === "revoke");
    assert.equal(revoked.body.get("token"), "rt2");
    assert.equal(revoked.body.get("token_type_hint"), "refresh_token");
    assert.equal(revoked.body.get("client_id"), "oaiapp_test");
    const loggedOutStatus = await manager.getStatus();
    assert.deepEqual(loggedOutStatus, {
      loggedIn: false,
      pending: false,
      email: "user@example.com",
    });
    const afterLogout = JSON.parse(await fs.readFile(temp.filePath, "utf8"));
    assert.equal(afterLogout.credential, undefined);
    assert.equal(afterLogout.registration.clientId, "oaiapp_test");
    await assert.rejects(
      () => manager.getAccessToken(),
      (error) => error instanceof SiwcAuthError && error.code === "not_logged_in",
    );

    // 重新登录：复用已签发 client_id 与账号提示，不带 agent_name_hint；回调可省略 client_id
    const reauthStatus = await manager.login({
      onAuthorizeUrl: (url) => {
        const params = new URL(url).searchParams;
        authorizeParams.push(params);
        expectedNonce = params.get("nonce");
        fake.resolve({ code: "code-2", state: params.get("state") });
      },
    });
    assert.equal(reauthStatus.loggedIn, true);
    assert.equal(fake.closeCount(), 2);
    const second = authorizeParams[1];
    assert.equal(second.get("client_id"), "oaiapp_test");
    assert.equal(second.has("agent_name_hint"), false);
    assert.equal(second.get("login_hint"), "user@example.com");
    assert.equal(second.get("id_token_hint"), "id-token-2");
  } finally {
    await temp.cleanup();
  }
});

test("刷新返回 invalid_grant：清理本地凭据并保留注册信息", async () => {
  const temp = await tempFilePath();
  try {
    const nowMs = 1_800_000_000_000;
    const store = new SiwcCredentialStore(temp.filePath);
    await store.write({
      schemaVersion: 1,
      extAgentHostId: "urn:uuid:host-1",
      registration: { clientId: "oaiapp_test", email: "user@example.com", subject: "user_1" },
      credential: {
        email: "user@example.com",
        issuer: "https://auth.openai.com",
        subject: "user_1",
        clientId: "oaiapp_test",
        idToken: "id-1",
        accessToken: "at-expired",
        refreshToken: "rt-reused",
        tokenType: "Bearer",
        expiresIn: 3600,
        expiresAt: nowMs + 10_000,
        scopes: ["openid", "chatgpt.tokens.use.direct"],
        planEnabled: true,
        savedAt: new Date(nowMs).toISOString(),
      },
    });
    const fetchImpl = async () =>
      jsonResponse({ error: "invalid_grant", error_description: "refresh token reused" }, 400);
    const manager = new SiwcAuthManager({ filePath: temp.filePath, now: () => nowMs, fetchImpl });

    await assert.rejects(
      () => manager.getAccessToken(),
      (error) => error instanceof SiwcAuthError && error.code === "refresh_failed",
    );
    const status = await manager.getStatus();
    assert.equal(status.loggedIn, false);
    assert.equal(status.email, "user@example.com");
    const stored = JSON.parse(await fs.readFile(temp.filePath, "utf8"));
    assert.equal(stored.credential, undefined);
    assert.equal(stored.registration.clientId, "oaiapp_test");
    assert.equal(stored.extAgentHostId, "urn:uuid:host-1");
  } finally {
    await temp.cleanup();
  }
});
