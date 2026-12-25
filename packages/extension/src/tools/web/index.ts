import type { Capability } from "@native-agent/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";
import { WEB_FETCH_TOOL_LINE, WEB_RULES, WEB_SEARCH_TOOL_LINE } from "./prompt.ts";
import { createSearchProvider } from "./search.ts";
import { createWebTools } from "./tools.ts";

export { createWebTools, type WebToolsOptions } from "./tools.ts";

/**
 * web 能力：联网搜索未启用且没有 MCP 搜索工具时返回 null；
 * web_fetch 随能力提供，web_search 仅在需要内置搜索时提供。
 */
export function createWebCapability(context: CapabilityAssemblyContext): Capability | null {
  const { config, apiKey, searchApiKey, mcpManager, log } = context;
  const hasMcpSearch = mcpManager.hasTool("websearch", "search");
  if (config.searchProvider === "off" && !hasMcpSearch) {
    return null;
  }
  const includeSearch = config.searchProvider !== "off" && !hasMcpSearch;
  const tools = createWebTools({
    provider: createSearchProvider(config.searchProvider, searchApiKey?.trim() || apiKey),
    log,
  }).filter(
    (tool) =>
      tool.spec.name === "web_fetch" ||
      (includeSearch && tool.spec.name === "web_search"),
  );
  const toolLines = includeSearch
    ? [WEB_SEARCH_TOOL_LINE, WEB_FETCH_TOOL_LINE]
    : [WEB_FETCH_TOOL_LINE];
  return { id: "web", tools, prompt: { toolLines: [...toolLines], rules: [...WEB_RULES] } };
}
