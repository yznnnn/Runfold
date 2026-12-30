/**
 * 免 API Key 的多引擎联网搜索实现（参考 AgentHub apps/web-search-mcp/src/engine.ts 精简改写）。
 * 支持多引擎并发查询与结果合并去重、查询规范化与内存缓存、HTTP 代理（CONNECT 隧道），零第三方依赖。
 */
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";

const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Encoding": "identity",
};

const DEFAULT_COUNT = 5;
const MAX_COUNT = 10;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_EARLY_RETURN_MS = 1000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_LIMIT = 50;

export interface SearchHit {
  title: string;
  link: string;
  desc: string;
}

export interface SearchOptions {
  count?: number;
  timeoutMs?: number;
  /** 未提供时读取环境变量 SEARCH_PROXY_URL */
  proxyUrl?: string;
  /** 跳过缓存（测试用） */
  bypassCache?: boolean;
  /** 首个引擎返回结果后，等待其余引擎的宽限时间（默认 1000ms） */
  earlyReturnMs?: number;
}

export function decodeHtmlEntities(input: string): string {
  if (!input) {
    return "";
  }
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    ldquo: "“",
    rdquo: "”",
    lsquo: "‘",
    rsquo: "’",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    middot: "·",
    copy: "©",
    reg: "®",
    trade: "™",
  };
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const hex = code[1]?.toLowerCase() === "x";
      const num = Number.parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10);
      if (Number.isFinite(num) && num > 0 && num <= 0x10ffff) {
        try {
          return String.fromCodePoint(num);
        } catch {
          return match;
        }
      }
      return match;
    }
    return named[code.toLowerCase()] ?? match;
  });
}

export function cleanInline(html: string): string {
  if (!html) {
    return "";
  }
  const stripped = html.replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(stripped).replace(/\s+/g, " ").trim();
}

export function decodeDdgUrl(href: string): string {
  const decoded = decodeHtmlEntities(href);
  const match = /[?&]uddg=([^&]+)/.exec(decoded);
  if (match) {
    try {
      return decodeURIComponent(match[1]!);
    } catch {
      // 保留原始地址
    }
  }
  return decoded.startsWith("//") ? `https:${decoded}` : decoded;
}

export function decodeBytes(bytes: Uint8Array, contentType = ""): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  let charset = "";
  const contentTypeMatch = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType);
  if (contentTypeMatch) {
    charset = contentTypeMatch[1]!;
  }
  if (!charset) {
    const head = new TextDecoder("latin1").decode(
      bytes.subarray(0, Math.min(4096, bytes.length)),
    );
    const metaMatch = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
    if (metaMatch) {
      charset = metaMatch[1]!;
    }
  }
  const normalize = (label: string): string => {
    const lower = label.toLowerCase();
    if (lower === "gb2312" || lower === "gbk" || lower === "gb_2312-80") {
      return "gb18030";
    }
    if (lower === "utf8") {
      return "utf-8";
    }
    return lower;
  };
  if (charset) {
    try {
      return new TextDecoder(normalize(charset)).decode(bytes);
    } catch {
      // 编码不支持时继续按默认顺序尝试
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // 不是合法 UTF-8
  }
  try {
    return new TextDecoder("gb18030").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function extractDdgLite(html: string, max: number): SearchHit[] {
  const items = [
    ...html.matchAll(/<a\b([^>]*class=['"]result-link['"][^>]*)>([\s\S]*?)<\/a>/gi),
  ];
  const snippets = [...html.matchAll(/<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi)];
  const hits: SearchHit[] = [];
  for (let i = 0; i < items.length && hits.length < max; i += 1) {
    const attrs = items[i]![1] ?? "";
    const href = /href="([^"]+)"/i.exec(attrs)?.[1];
    if (!href) {
      continue;
    }
    const link = decodeDdgUrl(href);
    const title = cleanInline(items[i]![2] ?? "");
    const desc = snippets[i] ? cleanInline(snippets[i]![1] ?? "") : "";
    if (title && link) {
      hits.push({ title, link, desc });
    }
  }
  return hits;
}

export function extractBingHtml(html: string, max: number): SearchHit[] {
  const blocks = [...html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/gi)];
  const hits: SearchHit[] = [];
  for (const block of blocks) {
    if (hits.length >= max) {
      break;
    }
    const htmlBlock = block[0];
    const match = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(htmlBlock);
    if (!match) {
      continue;
    }
    const link = decodeHtmlEntities(match[1]!);
    const title = cleanInline(match[2]!);
    if (!title || !link) {
      continue;
    }
    const desc = cleanInline(/<p[^>]*>([\s\S]*?)<\/p>/i.exec(htmlBlock)?.[1] ?? "");
    hits.push({ title, link, desc });
  }
  return hits;
}

export function extractBingRss(xml: string, max: number): SearchHit[] {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  const hits: SearchHit[] = [];
  for (const item of items) {
    if (hits.length >= max) {
      break;
    }
    const block = item[1] ?? "";
    const title = decodeHtmlEntities(/<title>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "").trim();
    const link = (/<link>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? "").trim();
    const descRaw = decodeHtmlEntities(
      /<description>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? "",
    );
    if (title && link) {
      hits.push({ title, link, desc: cleanInline(descRaw) });
    }
  }
  return hits;
}

export function extractSo360(html: string, max: number): SearchHit[] {
  const blocks = [...html.matchAll(/<li[^>]*class="res-list"[^>]*>[\s\S]*?<\/li>/gi)];
  const hits: SearchHit[] = [];
  for (const block of blocks) {
    if (hits.length >= max) {
      break;
    }
    const htmlBlock = block[0];
    const title = cleanInline(
      /<h3[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(htmlBlock)?.[1] ?? "",
    );
    if (!title) {
      continue;
    }
    let link = "";
    const mdUrl = /data-mdurl="([^"]+)"/i.exec(htmlBlock)?.[1];
    if (mdUrl) {
      link = decodeHtmlEntities(mdUrl);
    } else {
      const href = /<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"/i.exec(htmlBlock)?.[1];
      if (href) {
        link = decodeHtmlEntities(href);
        if (link.startsWith("//")) {
          link = `https:${link}`;
        }
      }
    }
    if (!link || /^\/s\?/.test(link) || /tv\.360kan\.com/.test(link)) {
      continue;
    }
    let desc = cleanInline(
      /<span[^>]*class="res-list-summary"[^>]*>([\s\S]*?)<\/span>/i.exec(htmlBlock)?.[1] ??
        /<p[^>]*>([\s\S]*?)<\/p>/i.exec(htmlBlock)?.[1] ??
        "",
    );
    if (desc.length > 300) {
      desc = `${desc.slice(0, 300)}…`;
    }
    hits.push({ title, link, desc });
  }
  return hits;
}

export function normalizeSearchQuery(input: string): string {
  return input
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[?？!！。]+$/g, "")
    .trim();
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  contentType: string;
  bytes: Uint8Array;
}

function collectResponse(response: http.IncomingMessage): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      response.destroy();
      reject(error);
    };
    response.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        fail(new Error("响应内容过大"));
        return;
      }
      chunks.push(chunk);
    });
    response.on("error", (error) => fail(error));
    response.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        contentType: String(response.headers["content-type"] ?? ""),
        bytes: new Uint8Array(Buffer.concat(chunks)),
      });
    });
  });
}

function proxyAuthorization(proxy: URL): string | undefined {
  if (!proxy.username) {
    return undefined;
  }
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

function createAbortError(): Error {
  const error = new Error("请求已取消");
  error.name = "AbortError";
  return error;
}

function openTunnel(
  targetHost: string,
  targetPort: number,
  proxy: URL,
  auth: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    if (signal?.aborted) {
      fail(createAbortError());
      return;
    }
    const request = http.request({
      host: proxy.hostname,
      port: Number(proxy.port || 80),
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers: {
        Host: `${targetHost}:${targetPort}`,
        ...(auth ? { "Proxy-Authorization": auth } : {}),
      },
    });
    const onAbort = (): void => {
      request.destroy();
      fail(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      request.destroy();
      fail(new Error(`代理连接超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
    request.once("connect", (response, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (response.statusCode !== 200) {
        socket.destroy();
        clearTimeout(timer);
        fail(new Error(`代理 CONNECT 失败（HTTP ${response.statusCode ?? 0}）`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: targetHost });
      const tlsTimer = setTimeout(() => {
        tlsSocket.destroy();
        fail(new Error(`TLS 握手超时（${timeoutMs}ms）`));
      }, timeoutMs);
      tlsTimer.unref?.();
      tlsSocket.once("secureConnect", () => {
        clearTimeout(timer);
        clearTimeout(tlsTimer);
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
        cleanup();
        resolve(tlsSocket);
      });
      tlsSocket.once("error", (error) => {
        clearTimeout(tlsTimer);
        fail(error);
      });
      socket.once("error", (error) => {
        clearTimeout(tlsTimer);
        fail(error);
      });
    });
    request.once("error", (error) => {
      clearTimeout(timer);
      fail(error);
    });
    request.end();
  });
}

function requestHttpsThroughTunnel(
  url: URL,
  proxy: URL,
  auth: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    let settled = false;
    let activeSocket: tls.TLSSocket | undefined;
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      activeSocket?.destroy();
      fail(createAbortError());
    };
    if (signal?.aborted) {
      fail(createAbortError());
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    openTunnel(
      url.hostname,
      url.port ? Number(url.port) : 443,
      proxy,
      auth,
      timeoutMs,
      signal,
    )
      .then((tlsSocket) => {
        activeSocket = tlsSocket;
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
        (agent as unknown as { createConnection: () => tls.TLSSocket }).createConnection =
          () => tlsSocket;
        const request = https.request(
          {
            host: url.hostname,
            port: url.port ? Number(url.port) : 443,
            path: `${url.pathname}${url.search}`,
            method: "GET",
            headers: {
              ...DEFAULT_HEADERS,
              Host: url.host,
            },
            agent,
          },
          (response) => {
            collectResponse(response).then(
              (result) => {
                if (settled) {
                  return;
                }
                settled = true;
                cleanup();
                tlsSocket.destroy();
                resolve(result);
              },
              (error) => {
                tlsSocket.destroy();
                fail(error);
              },
            );
          },
        );
        request.setTimeout(timeoutMs, () => {
          request.destroy(new Error(`请求超时（${timeoutMs}ms）`));
        });
        request.once("error", (error) => {
          tlsSocket.destroy();
          fail(error);
        });
        request.end();
      })
      .catch(fail);
  });
}

function requestHttpThroughProxy(
  url: URL,
  proxy: URL,
  auth: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    if (signal?.aborted) {
      fail(createAbortError());
      return;
    }
    const request = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port || 80),
        method: "GET",
        path: url.href,
        headers: {
          ...DEFAULT_HEADERS,
          Host: url.host,
          ...(auth ? { "Proxy-Authorization": auth } : {}),
        },
      },
      (response) => {
        collectResponse(response).then(
          (result) => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            resolve(result);
          },
          (error) => fail(error),
        );
      },
    );
    const onAbort = (): void => {
      request.destroy();
      fail(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`请求超时（${timeoutMs}ms）`));
    });
    request.once("error", (error) => {
      fail(error);
    });
    request.end();
  });
}

async function requestOnce(
  url: URL,
  proxyUrl: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawResponse> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (!proxyUrl) {
    const controller = new AbortController();
    let timedOut = false;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      controller.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    try {
      const response = await fetch(url.href, {
        headers: DEFAULT_HEADERS,
        redirect: "manual",
        signal: controller.signal,
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return {
        status: response.status,
        headers: headers as http.IncomingHttpHeaders,
        contentType: response.headers.get("content-type") ?? "",
        bytes,
      };
    } catch (error) {
      if (aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        throw new Error(`请求超时（${timeoutMs}ms）`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  const proxy = new URL(proxyUrl);
  if (proxy.protocol !== "http:") {
    throw new Error("仅支持 http:// 代理地址");
  }
  const auth = proxyAuthorization(proxy);
  return url.protocol === "http:"
    ? requestHttpThroughProxy(url, proxy, auth, timeoutMs, signal)
    : requestHttpsThroughTunnel(url, proxy, auth, timeoutMs, signal);
}

async function fetchText(
  rawUrl: string,
  timeoutMs: number,
  proxyUrl?: string,
  signal?: AbortSignal,
): Promise<{ body: string; contentType: string; finalUrl: string }> {
  let current = new URL(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await requestOnce(current, proxyUrl, timeoutMs, signal);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      const locationText = Array.isArray(location) ? location[0] : location;
      if (!locationText) {
        throw new Error(`HTTP ${response.status} 缺少重定向地址`);
      }
      const next = new URL(locationText, current);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error(`不支持的重定向协议：${next.protocol}`);
      }
      current = next;
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status}`);
    }
    return {
      body: decodeBytes(response.bytes, response.contentType),
      contentType: response.contentType,
      finalUrl: current.href,
    };
  }
  throw new Error("重定向次数过多");
}

interface EngineDefinition {
  id: string;
  label: string;
  buildUrl(encodedQuery: string, count: number): string;
  parse(body: string, max: number): SearchHit[];
  proxy: "never" | "if-configured" | "always";
}

const BING_HTML_ENGINE: EngineDefinition = {
  id: "bing-html",
  label: "Bing",
  proxy: "never",
  buildUrl: (encoded, count) =>
    `https://www.bing.com/search?q=${encoded}&count=${count}&setlang=zh-Hans`,
  parse: extractBingHtml,
};

const BING_RSS_ENGINE: EngineDefinition = {
  id: "bing-rss",
  label: "Bing RSS",
  proxy: "never",
  buildUrl: (encoded, count) =>
    `https://www.bing.com/search?format=rss&q=${encoded}&count=${count}`,
  parse: extractBingRss,
};

const SO360_ENGINE: EngineDefinition = {
  id: "360",
  label: "360 搜索",
  proxy: "if-configured",
  buildUrl: (encoded) => `https://www.so.com/s?q=${encoded}`,
  parse: extractSo360,
};

const DDG_ENGINE: EngineDefinition = {
  id: "duckduckgo",
  label: "DuckDuckGo",
  proxy: "always",
  buildUrl: (encoded) => `https://lite.duckduckgo.com/lite/?q=${encoded}`,
  parse: extractDdgLite,
};

function buildEngines(query: string, hasProxy: boolean): EngineDefinition[] {
  const isChinese = /[\u4e00-\u9fff]/.test(query);
  if (isChinese) {
    const engines: EngineDefinition[] = [SO360_ENGINE, BING_HTML_ENGINE, BING_RSS_ENGINE];
    if (hasProxy) {
      engines.push(DDG_ENGINE);
    }
    return engines;
  }
  const engines: EngineDefinition[] = [BING_HTML_ENGINE];
  if (hasProxy) {
    engines.push(DDG_ENGINE);
  }
  engines.push(BING_RSS_ENGINE);
  return engines;
}

function normalizeResultUrl(link: string): string | undefined {
  try {
    const url = new URL(link);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    url.hash = "";
    const dropParams = new Set([
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "spm",
      "from",
      "fbclid",
      "gclid",
    ]);
    for (const key of [...url.searchParams.keys()]) {
      if (dropParams.has(key.toLowerCase())) {
        url.searchParams.delete(key);
      }
    }
    let href = url.href;
    if (href.endsWith("/")) {
      href = href.slice(0, -1);
    }
    return href;
  } catch {
    return undefined;
  }
}

interface CachedSearch {
  expiresAt: number;
  value: string;
}

const searchCache = new Map<string, CachedSearch>();

export function clearSearchCache(): void {
  searchCache.clear();
}

function readCache(key: string): string | undefined {
  const entry = searchCache.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    searchCache.delete(key);
    return undefined;
  }
  searchCache.delete(key);
  searchCache.set(key, entry);
  return entry.value;
}

function writeCache(key: string, value: string): void {
  searchCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  while (searchCache.size > CACHE_LIMIT) {
    const oldest = searchCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    searchCache.delete(oldest);
  }
}

function formatResults(
  query: string,
  sources: string[],
  hits: Array<SearchHit & { source: string }>,
): string {
  const lines = hits.map((hit, index) => {
    const desc = hit.desc.length > 320 ? `${hit.desc.slice(0, 320)}…` : hit.desc;
    const sourceSuffix = sources.length > 1 ? ` [${hit.source}]` : "";
    return `${index + 1}. ${hit.title}${sourceSuffix}\n   ${hit.link}${desc ? `\n   ${desc}` : ""}`;
  });
  const sourceText = sources.length > 0 ? sources.join(" / ") : "无";
  return `搜索结果（查询：${query}，来源：${sourceText}，共 ${hits.length} 条）：\n${lines.join("\n")}`;
}

export async function searchWeb(query: string, options: SearchOptions = {}): Promise<string> {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) {
    throw new Error("query 不能为空");
  }
  const rawCount = options.count ?? DEFAULT_COUNT;
  const count = Math.min(
    MAX_COUNT,
    Math.max(1, Number.isFinite(rawCount) ? Math.floor(rawCount) : DEFAULT_COUNT),
  );
  const envTimeout = Number(process.env.SEARCH_TIMEOUT_MS ?? "");
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(Math.max(Math.round(options.timeoutMs), 1000), 30000)
      : Number.isFinite(envTimeout) && envTimeout > 0
        ? Math.min(Math.max(Math.round(envTimeout), 1000), 30000)
        : DEFAULT_TIMEOUT_MS;
  const rawEarlyReturn = process.env.SEARCH_EARLY_RETURN_MS?.trim();
  const envEarlyReturn = rawEarlyReturn ? Number(rawEarlyReturn) : Number.NaN;
  const earlyReturnMs =
    typeof options.earlyReturnMs === "number" &&
    Number.isFinite(options.earlyReturnMs) &&
    options.earlyReturnMs >= 0
      ? Math.min(Math.max(Math.round(options.earlyReturnMs), 0), 10000)
      : Number.isFinite(envEarlyReturn) && envEarlyReturn >= 0
        ? Math.min(Math.round(envEarlyReturn), 10000)
        : DEFAULT_EARLY_RETURN_MS;
  const proxyUrl = (options.proxyUrl ?? process.env.SEARCH_PROXY_URL ?? "").trim();
  const hasProxy = proxyUrl.length > 0;
  const cacheKey = `${normalized.toLowerCase()}|${count}|${hasProxy ? "proxy" : "direct"}`;
  if (!options.bypassCache) {
    const cached = readCache(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  }

  const engines = buildEngines(normalized, hasProxy);
  const encoded = encodeURIComponent(normalized);
  const perEngineMax = Math.min(MAX_COUNT, Math.max(count, 4));
  type EngineResult = { engine: EngineDefinition; hits: SearchHit[]; error: string };
  const engineResults: Array<EngineResult | undefined> = new Array(engines.length).fill(undefined);
  const controllers = engines.map(() => new AbortController());
  let earlyTimer: NodeJS.Timeout | undefined;
  let resolveEarly: (() => void) | undefined;
  const earlySignal = new Promise<void>((resolve) => {
    resolveEarly = resolve;
  });
  let sawSuccessfulEngine = false;

  const tasks = engines.map(async (engine, index) => {
    const controller = controllers[index]!;
    const useProxy =
      engine.proxy === "always"
        ? proxyUrl
        : engine.proxy === "if-configured"
          ? proxyUrl
          : undefined;
    try {
      const { body } = await fetchText(
        engine.buildUrl(encoded, perEngineMax),
        timeoutMs,
        useProxy || undefined,
        controller.signal,
      );
      const hits = engine.parse(body, perEngineMax);
      engineResults[index] = { engine, hits, error: "" };
      if (hits.length > 0 && !sawSuccessfulEngine) {
        sawSuccessfulEngine = true;
        earlyTimer = setTimeout(() => {
          resolveEarly?.();
        }, earlyReturnMs);
        earlyTimer.unref?.();
      }
    } catch (error) {
      engineResults[index] = {
        engine,
        hits: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  const allSettled = Promise.all(tasks);
  await Promise.race([
    allSettled,
    earlySignal.then(() => {
      // 已有引擎返回结果，宽限期结束：取消仍在等待的慢引擎
      for (let index = 0; index < controllers.length; index += 1) {
        if (!engineResults[index]) {
          controllers[index]!.abort();
        }
      }
    }),
  ]);
  if (earlyTimer) {
    clearTimeout(earlyTimer);
  }
  const results = engineResults.filter((item): item is EngineResult => Boolean(item));

  const seen = new Set<string>();
  const merged: Array<SearchHit & { source: string }> = [];
  const maxLength = Math.max(0, ...results.map((item) => item.hits.length));
  for (let rank = 0; rank < maxLength && merged.length < count; rank += 1) {
    for (const result of results) {
      const hit = result.hits[rank];
      if (!hit) {
        continue;
      }
      const key = normalizeResultUrl(hit.link);
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push({ ...hit, source: result.engine.label });
      if (merged.length >= count) {
        break;
      }
    }
  }

  if (merged.length === 0) {
    const details = results
      .filter((item) => item.error)
      .map((item) => `${item.engine.label}：${item.error}`);
    const noResult = results
      .filter((item) => !item.error)
      .map((item) => `${item.engine.label} 未返回结果`);
    throw new Error(`未获取到搜索结果（${[...details, ...noResult].join("；")}）`);
  }

  const sources = results
    .filter((item) => item.hits.length > 0)
    .map((item) => item.engine.label);
  const output = formatResults(normalized, sources, merged);
  if (!options.bypassCache) {
    writeCache(cacheKey, output);
  }
  return output;
}
