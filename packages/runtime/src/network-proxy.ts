import { execFileSync } from "node:child_process";
import { createProxyFetch } from "@runfold/llm";

const PROXY_ENV_ORDER = [
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "HTTP_PROXY",
  "http_proxy",
] as const;

export interface ProxyResolutionInput {
  /** VS Code 的 http.proxy 设置值（URL 或 "off"） */
  httpProxySetting?: string;
  env?: NodeJS.ProcessEnv;
  readWindowsProxy?: () => string | undefined;
}

/** 归一化代理地址：接受 host:port 或带 http/https scheme 的 URL */
export function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    return withScheme;
  } catch {
    return undefined;
  }
}

/** Windows ProxyServer 可能是 "host:port" 或 "http=a;https=b;socks=c"，优先取 https / http 项 */
function pickWindowsProxyServer(raw: string): string | undefined {
  let fallback: string | undefined;
  let http: string | undefined;
  let https: string | undefined;
  for (const entry of raw.split(";").map((item) => item.trim()).filter(Boolean)) {
    const index = entry.indexOf("=");
    if (index <= 0) {
      fallback ??= entry;
      continue;
    }
    const key = entry.slice(0, index).trim().toLowerCase();
    const value = entry.slice(index + 1).trim();
    if (key === "https") {
      https ??= value;
    } else if (key === "http") {
      http ??= value;
    }
  }
  return https ?? http ?? fallback;
}

function parseRegValue(output: string, name: string): string | undefined {
  const line = output
    .split(/\r?\n/)
    .find((item) => item.toLowerCase().includes(name.toLowerCase()));
  const match = line?.match(/REG_(?:SZ|DWORD)\s+(.+)$/i);
  return match ? match[1].trim() : undefined;
}

function readWindowsProxyServer(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  try {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const query = (name: string): string =>
      execFileSync("reg", ["query", key, "/v", name], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      });
    const enabled = parseRegValue(query("ProxyEnable"), "ProxyEnable");
    if (!enabled || !(enabled === "1" || /^0x0*1$/i.test(enabled))) {
      return undefined;
    }
    return parseRegValue(query("ProxyServer"), "ProxyServer");
  } catch {
    return undefined;
  }
}

/**
 * 解析扩展网络请求应使用的代理地址：VS Code http.proxy 设置 > 代理环境变量 > Windows 系统代理。
 * Node 内置 fetch 不会自动读取系统代理，需显式注入代理 fetch 才能访问受地区限制的服务。
 */
export function resolveNetworkProxy(input: ProxyResolutionInput = {}): string | undefined {
  const settingRaw = input.httpProxySetting?.trim();
  if (settingRaw && settingRaw.toLowerCase() === "off") {
    // VS Code 的 http.proxy = "off" 表示显式禁用代理，不再回退到环境变量或系统代理
    return undefined;
  }
  const configured = normalizeProxyUrl(settingRaw);
  if (configured) {
    return configured;
  }
  const env = input.env ?? process.env;
  for (const name of PROXY_ENV_ORDER) {
    const resolved = normalizeProxyUrl(env[name]);
    if (resolved) {
      return resolved;
    }
  }
  const reader = input.readWindowsProxy ?? readWindowsProxyServer;
  const raw = reader();
  if (!raw) {
    return undefined;
  }
  const picked = pickWindowsProxyServer(raw);
  return normalizeProxyUrl(picked);
}

/** 按已解析的代理地址创建模型网络请求用的 fetch；无代理时返回 undefined 走默认全局 fetch */
export function createModelFetch(proxyUrl: string | undefined): typeof fetch | undefined {
  return proxyUrl ? createProxyFetch(proxyUrl) : undefined;
}

/** 隐藏代理 URL 中的凭据，供日志安全输出 */
export function describeProxyUrl(proxyUrl: string): string {
  try {
    const url = new URL(proxyUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "已配置代理";
  }
}
