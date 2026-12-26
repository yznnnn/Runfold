import type { Capability } from "@native-agent/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";
import type { ResolvedCapability, ResolvedToolStatus } from "../resolve.ts";
import { WEB_FETCH_TOOL_LINE, WEB_RULES, WEB_SEARCH_TOOL_LINE } from "./prompt.ts";
import { createSearchProvider } from "./search.ts";
import { webFetchSpec, webSearchSpec } from "./specs.ts";
import { createWebTools } from "./tools.ts";

export { createWebTools, type WebToolsOptions } from "./tools.ts";

const SEARCH_DISABLED_OFF = "联网搜索已关闭";
const SEARCH_DISABLED_NO_KEY = "未配置联网搜索 API Key";
const SEARCH_REPLACED_BY_MCP = "已由 MCP websearch 的 search 工具提供";

/**
 * web 能力解析：联网搜索与网页抓取共用独立的搜索服务凭据（searchApiKey），
 * 不回退复用当前模型的 API Key；存在 MCP 搜索工具时只提供 web_fetch。
 * 同时产出工具清单状态（含未启用原因），供设置页与运行时共用。
 */
export function resolveWebCapability(context: CapabilityAssemblyContext): ResolvedCapability {
  const { config, searchApiKey, mcpManager, log } = context;
  const provider = createSearchProvider(config.searchProvider, searchApiKey);
  const hasMcpSearch = mcpManager.hasTool("websearch", "search");
  const disabledReason =
    config.searchProvider === "off" ? SEARCH_DISABLED_OFF : SEARCH_DISABLED_NO_KEY;

  const fetchEnabled = Boolean(provider);
  const searchEnabled = fetchEnabled && !hasMcpSearch;
  const searchStatus = searchEnabled
    ? undefined
    : hasMcpSearch
      ? SEARCH_REPLACED_BY_MCP
      : disabledReason;
  const tools: ResolvedToolStatus[] = [
    {
      spec: webFetchSpec,
      enabled: fetchEnabled,
      ...(fetchEnabled ? {} : { statusText: disabledReason }),
    },
    {
      spec: webSearchSpec,
      enabled: searchEnabled,
      ...(searchStatus ? { statusText: searchStatus } : {}),
    },
  ];

  if (!provider) {
    return { id: "web", enabled: false, reason: disabledReason, tools };
  }

  const includeSearch = !hasMcpSearch;
  const capability: Capability = {
    id: "web",
    tools: createWebTools({ provider, log }).filter(
      (tool) =>
        tool.spec.name === "web_fetch" ||
        (includeSearch && tool.spec.name === "web_search"),
    ),
    prompt: {
      toolLines: includeSearch
        ? [WEB_SEARCH_TOOL_LINE, WEB_FETCH_TOOL_LINE]
        : [WEB_FETCH_TOOL_LINE],
      rules: [...WEB_RULES],
    },
  };
  return { id: "web", enabled: true, capability, tools };
}

/** 仅取可执行能力定义（兼容既有调用方） */
export function createWebCapability(context: CapabilityAssemblyContext): Capability | null {
  return resolveWebCapability(context).capability ?? null;
}
