import { ProxyAgent, fetch as undiciFetch } from "undici";

/**
 * 创建经由 HTTP/HTTPS 代理转发的 fetch 实现（支持流式响应与 AbortSignal）。
 * Node 内置 fetch 不会读取 Windows 系统代理或 VS Code 的 http.proxy 配置，
 * 在需要代理才能访问模型服务的环境下通过此实现显式注入代理。
 */
export function createProxyFetch(proxyUrl: string): typeof fetch {
  const dispatcher = new ProxyAgent(proxyUrl);
  return ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
    undiciFetch(input, { ...init, dispatcher })) as unknown as typeof fetch;
}
