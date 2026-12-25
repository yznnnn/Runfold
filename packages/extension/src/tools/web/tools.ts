import type { ChatMessage, ToolDefinition } from "@native-agent/agent-core/types";
import { asOptionalNumber, asString, json } from "../shared/args.ts";
import { normalizeHttpUrl, type SearchProvider } from "./search.ts";
import { webFetchSpec, webSearchSpec } from "./specs.ts";

const URL_PATTERN = /https?:\/\/[^\s"'<>()[\]{}，。；、！？]+/gi;

/** 收集用户消息与工具结果中出现过的 URL，用于限制 web_fetch 只能抓取对话上下文中的地址 */
function collectKnownUrls(messages: readonly ChatMessage[]): string[] {
  const urls = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "tool") {
      continue;
    }
    const matches = message.content.match(URL_PATTERN);
    if (!matches) {
      continue;
    }
    for (const match of matches) {
      const normalized = normalizeHttpUrl(match.replace(/[.,;:!?]+$/g, ""));
      if (normalized) {
        urls.add(normalized);
      }
    }
  }
  return [...urls];
}

const SEARCH_DISABLED_MESSAGE =
  "联网搜索未启用或未配置 API Key。请在设置中开启联网搜索，并填写 DeepSeek API Key（或复用已配置的模型 API Key）。";

export interface WebToolsOptions {
  /** 搜索与网页抓取服务；未配置时调用工具会给出明确错误提示 */
  provider?: SearchProvider;
  /** 调试日志回调（由组合根注入，如扩展 Output 面板） */
  log?: (line: string) => void;
}

function requireProvider(options: WebToolsOptions): SearchProvider {
  if (!options.provider) {
    throw new Error(SEARCH_DISABLED_MESSAGE);
  }
  return options.provider;
}

/** 按注入的搜索服务创建 web 工具 */
export function createWebTools(options: WebToolsOptions): ToolDefinition[] {
  return [
    {
      spec: webSearchSpec,
      describeApproval(args) {
        const query = typeof args.query === "string" ? args.query : JSON.stringify(args);
        return { summary: `搜索网页：${query}` };
      },
      async execute(args, { signal }) {
        const query = asString(args.query, "query");
        const provider = requireProvider(options);
        options.log?.(
          `[web_search] provider=${provider.id} query=${JSON.stringify(query.slice(0, 120))}`,
        );
        const results = await provider.search(query, {
          count: asOptionalNumber(args.count),
          signal,
        });
        return {
          ok: true,
          content: json({
            query,
            results: results.map((item) => ({
              title: item.title,
              url: item.url,
              summary: item.summary,
              ...(item.date ? { date: item.date } : {}),
            })),
          }),
        };
      },
    },
    {
      spec: webFetchSpec,
      describeApproval(args) {
        const url = typeof args.url === "string" ? args.url : "(未知 URL)";
        return { summary: `读取网页：${url}` };
      },
      async execute(args, { signal, messages }) {
        const url = normalizeHttpUrl(asString(args.url, "url"));
        if (!url) {
          throw new Error("url 必须是合法的 http/https 地址");
        }
        if (!collectKnownUrls(messages).includes(url)) {
          throw new Error("出于安全考虑，只能抓取用户消息或搜索结果中出现过的 URL");
        }
        const provider = requireProvider(options);
        options.log?.(`[web_fetch] provider=${provider.id} url=${url}`);
        const result = await provider.fetch(url, { signal });
        return { ok: true, content: json(result) };
      },
    },
  ];
}
