import * as http from "node:http";
import { SIWC_REDIRECT_HOST, SIWC_REDIRECT_PATH } from "./oauth.ts";
import { SiwcAuthError } from "./types.ts";

export interface SiwcCallbackResult {
  code: string;
  state: string;
  clientId?: string;
  scope?: string;
}

export interface SiwcCallbackServer {
  /** 精确匹配授权请求中的 redirect_uri（http://127.0.0.1:<port>/auth/callback） */
  redirectUri: string;
  port: number;
  waitForCallback(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<SiwcCallbackResult>;
  close(): void;
}

export interface StartCallbackServerOptions {
  /** 优先尝试的端口，默认 1455；被占用时自动改用随机空闲端口 */
  preferredPort?: number;
  appName?: string;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resultPage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; min-height: 90vh; display: flex; align-items: center; justify-content: center; background: #f7f7f8; color: #202123; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
    main { max-width: 420px; padding: 28px 32px; border-radius: 12px; background: #fff; box-shadow: 0 8px 30px rgba(0, 0, 0, 0.08); text-align: center; }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0; color: #555; line-height: 1.6; font-size: 14px; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function listenOnce(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, SIWC_REDIRECT_HOST);
  });
}

/**
 * 启动本机 loopback 回调监听（127.0.0.1 任意端口，路径固定 /auth/callback）。
 * 仅处理一次授权回调，收到结果后由调用方 close()。
 */
export async function startCallbackServer(
  options: StartCallbackServerOptions = {},
): Promise<SiwcCallbackServer> {
  const appName = options.appName ?? "Native Agent";
  let resolveCallback!: (result: SiwcCallbackResult) => void;
  let rejectCallback!: (error: Error) => void;
  const resultPromise = new Promise<SiwcCallbackResult>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // 避免未及时挂载 waitForCallback 时产生未处理拒绝告警
  resultPromise.catch(() => undefined);
  let settled = false;
  const settle = (result: SiwcCallbackResult | Error): void => {
    if (settled) {
      return;
    }
    settled = true;
    if (result instanceof Error) {
      rejectCallback(result);
    } else {
      resolveCallback(result);
    }
  };

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${SIWC_REDIRECT_HOST}`);
    if (url.pathname !== SIWC_REDIRECT_PATH) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not Found");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const error = url.searchParams.get("error");
    if (error) {
      const description = url.searchParams.get("error_description") ?? "";
      response.end(resultPage(`${appName} 授权未完成`, description || error));
      settle(
        new SiwcAuthError(
          error === "access_denied"
            ? "已取消 ChatGPT 授权"
            : `ChatGPT 授权失败：${description || error}`,
          error === "access_denied" ? "login_cancelled" : "oauth_error",
          error,
        ),
      );
      return;
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) {
      response.end(resultPage(`${appName} 授权未完成`, "回调缺少 code 或 state 参数。"));
      settle(new SiwcAuthError("ChatGPT 登录回调缺少 code 或 state 参数", "oauth_error"));
      return;
    }
    response.end(
      resultPage(
        `${appName} 授权完成`,
        "已收到 ChatGPT 授权结果，可以关闭此页面并返回编辑器。",
      ),
    );
    const clientId = url.searchParams.get("client_id");
    const scope = url.searchParams.get("scope");
    settle({
      code,
      state,
      ...(clientId ? { clientId } : {}),
      ...(scope ? { scope } : {}),
    });
  });

  let port: number;
  try {
    port = await listenOnce(server, options.preferredPort ?? 1455);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
      throw new SiwcAuthError(
        `启动本机登录回调服务失败：${error instanceof Error ? error.message : String(error)}`,
        "network",
      );
    }
    try {
      port = await listenOnce(server, 0);
    } catch (fallbackError) {
      throw new SiwcAuthError(
        `启动本机登录回调服务失败：${
          fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
        }`,
        "network",
      );
    }
  }

  const redirectUri = `http://${SIWC_REDIRECT_HOST}:${port}${SIWC_REDIRECT_PATH}`;

  const waitForCallback: SiwcCallbackServer["waitForCallback"] = ({
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = {}) => {
    return new Promise<SiwcCallbackResult>((resolve, reject) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (action: () => void): void => {
        if (done) {
          return;
        }
        done = true;
        if (timer) {
          clearTimeout(timer);
        }
        signal?.removeEventListener("abort", onAbort);
        action();
      };
      const onAbort = (): void => {
        finish(() => reject(new SiwcAuthError("已取消 ChatGPT 登录", "login_cancelled")));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        finish(() => reject(new SiwcAuthError("等待浏览器授权超时，请重新发起登录", "login_timeout")));
      }, timeoutMs);
      resultPromise.then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
      );
    });
  };

  const close = (): void => {
    server.close();
    server.closeAllConnections?.();
  };

  return { redirectUri, port, waitForCallback, close };
}
