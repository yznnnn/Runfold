import type { Capability } from "@native-agent/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";
import { WEB_FETCH_TOOL_LINE, WEB_RULES, WEB_SEARCH_TOOL_LINE } from "./prompt.ts";
import { createSearchProvider } from "./search.ts";
import { createWebTools } from "./tools.ts";

export { createWebTools, type WebToolsOptions } from "./tools.ts";

/**
 * web 能力：联网搜索与网页抓取共用独立的搜索服务凭据（searchApiKey），
 * 不回退复用当前模型的 API Key；未配置可用搜索服务时返回 null。
 * 存在 MCP 搜索工具时只提供 web_fetch，web_search 由 MCP 工具承担。
 */
export function createWebCapability(context: CapabilityAssemblyContext): Capability | null {
  const { config, searchApiKey, mcpManager, log } = context;
  const provider = createSearchProvider(config.searchProvider, searchApiKey);
  if (!provider) {
    return null;
  }
  const hasMcpSearch = mcpManager.hasTool("websearch", "search");
  const includeSearch = !hasMcpSearch;
  const tools = createWebTools({ provider, log }).filter(
    (tool) =>
      tool.spec.name === "web_fetch" ||
      (includeSearch && tool.spec.name === "web_search"),
  );
  const toolLines = includeSearch
    ? [WEB_SEARCH_TOOL_LINE, WEB_FETCH_TOOL_LINE]
    : [WEB_FETCH_TOOL_LINE];
  return { id: "web", tools, prompt: { toolLines: [...toolLines], rules: [...WEB_RULES] } };
}
