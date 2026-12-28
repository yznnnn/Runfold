import * as fsp from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { resolveInside } from "../core/storage.ts";
import {
  createRoutes,
  RouteError,
  sendError,
  type ServerRoutesOptions,
  type ServerSpeechBridge,
} from "./routes.ts";

const ADMIN_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export interface RunfoldHttpServerOptions {
  host: string;
  port: number;
  dataDir: string;
  token: string;
  adminDir: string;
  speech?: ServerSpeechBridge;
  log: (line: string) => void;
}

/** 服务器模式内嵌 HTTP 服务：只依赖 Node 标准库，便于后续抽成独立入口 */
export class RunfoldHttpServer {
  private server?: http.Server;
  private listening?: { host: string; port: number };

  constructor(private readonly options: RunfoldHttpServerOptions) {}

  get address(): { host: string; port: number } | null {
    return this.listening ?? null;
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      return this.listening!;
    }
    const { host, port, adminDir, log } = this.options;
    const speechBridge: ServerSpeechBridge | undefined = this.options.speech;
    const handleApi = createRoutes({
      dataDir: this.options.dataDir,
      token: this.options.token,
      log,
      ...(speechBridge ? { speech: speechBridge } : {}),
    });
    const server = http.createServer((req, res) => {
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      res.on("finish", () => {
        log(`[server] ${method} ${pathname} ${res.statusCode}`);
      });
      const run = pathname.startsWith("/api/v1")
        ? handleApi(req, res)
        : this.handleAdmin(req, res, pathname, method, adminDir);
      void run.catch((error) => {
        if (error instanceof RouteError) {
          sendError(res, error.status, error.code, error.message, error.extra);
          return;
        }
        log(
          `[server] 请求处理异常 ${method} ${pathname}：${error instanceof Error ? error.message : String(error)}`,
        );
        if (!res.headersSent) {
          sendError(res, 500, "internal_error", "服务器内部错误");
        } else {
          res.end();
        }
      });
    });
    server.headersTimeout = 15_000;
    server.requestTimeout = 120_000;
    server.keepAliveTimeout = 20_000;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    }).catch((error) => {
      throw error;
    });

    const address = server.address();
    const actualPort =
      address && typeof address === "object" ? address.port : port;
    this.server = server;
    this.listening = { host, port: actualPort };
    return this.listening;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private async handleAdmin(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    method: string,
    adminDir: string,
  ): Promise<void> {
    if (method !== "GET" && method !== "HEAD") {
      sendError(res, 405, "invalid_request", "不支持的请求方法");
      return;
    }
    if (pathname === "/" || pathname === "/admin" || pathname === "/admin/") {
      await this.serveAdminFile(res, adminDir, "index.html");
      return;
    }
    if (pathname.startsWith("/admin/")) {
      let relative: string;
      try {
        relative = decodeURIComponent(pathname.slice("/admin/".length));
      } catch {
        throw new RouteError(400, "invalid_request", "路径编码非法");
      }
      const file = resolveInside(adminDir, relative);
      if (!file) {
        throw new RouteError(400, "invalid_request", "非法路径");
      }
      await this.serveAdminFile(res, adminDir, relative);
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    throw new RouteError(404, "not_found", "页面不存在");
  }

  private async serveAdminFile(
    res: http.ServerResponse,
    adminDir: string,
    relative: string,
  ): Promise<void> {
    const file = resolveInside(adminDir, relative);
    if (!file) {
      throw new RouteError(400, "invalid_request", "非法路径");
    }
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(file);
    } catch {
      throw new RouteError(404, "not_found", "文件不存在");
    }
    const contentType =
      ADMIN_CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "Content-Length": String(bytes.length),
    });
    res.end(bytes);
  }
}
