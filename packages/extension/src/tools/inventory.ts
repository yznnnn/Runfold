import type { AgentConfig, ToolSpec } from "@native-agent/agent-core";
import type { CapabilityToolInfo, ToolGroupId } from "@native-agent/protocol";
import type { McpManager } from "../mcp/manager";
import type { SkillManager } from "../skills/manager";
import { browserToolSpecs } from "./browser/specs.ts";
import { createCoreCapability } from "./core/index.ts";
import { webFetchSpec, webSearchSpec } from "./web/specs.ts";

export interface ToolInventoryContext {
  config: AgentConfig;
  /** 是否已配置独立的联网搜索 API Key（搜索与抓取共用该凭据） */
  hasSearchApiKey: boolean;
  browserEnabled: boolean;
  browserAvailable: boolean;
  browserError?: string;
  mcpManager: McpManager;
  skillManager: SkillManager;
}

const LOAD_SKILL_FALLBACK_SPEC: ToolSpec = {
  name: "load_skill",
  description: "按名称加载可用技能的完整说明（SKILL.md）与附带资源文件列表。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

/**
 * 汇总当前配置下的全部工具清单（含未启用项与原因），供设置界面「工具」页展示。
 * 启用状态与能力装配规则保持一致：core 始终启用，web 取决于联网搜索与 MCP 搜索，
 * 浏览器取决于开关，技能取决于是否存在已启用技能，MCP 仅列出已连接服务器提供的工具。
 */
export function buildToolInventory(context: ToolInventoryContext): CapabilityToolInfo[] {
  const tools: CapabilityToolInfo[] = [];
  const push = (
    spec: ToolSpec,
    group: ToolGroupId,
    enabled: boolean,
    statusText?: string,
  ): void => {
    tools.push({
      name: spec.name,
      description: spec.description,
      group,
      enabled,
      ...(spec.requiresApproval ? { requiresApproval: true } : {}),
      ...(statusText ? { statusText } : {}),
    });
  };

  for (const tool of createCoreCapability().tools) {
    push(tool.spec, "core", true);
  }

  const hasMcpSearch = context.mcpManager.hasTool("websearch", "search");
  const webDisabledReason =
    context.config.searchProvider === "off"
      ? "联网搜索已关闭"
      : "未配置联网搜索 API Key";
  const webEnabled = context.config.searchProvider !== "off" && context.hasSearchApiKey;
  push(webFetchSpec, "web", webEnabled, webEnabled ? undefined : webDisabledReason);
  const searchEnabled = webEnabled && !hasMcpSearch;
  push(
    webSearchSpec,
    "web",
    searchEnabled,
    searchEnabled
      ? undefined
      : hasMcpSearch
        ? "已由 MCP websearch 的 search 工具提供"
        : webDisabledReason,
  );

  const browserStatus = !context.browserEnabled
    ? "在「工具」页开启浏览器控制后可用"
    : !context.browserAvailable
      ? (context.browserError ?? "未检测到可用的系统浏览器")
      : undefined;
  for (const spec of browserToolSpecs) {
    push(spec, "browser", context.browserEnabled, browserStatus);
  }

  const skillTool = context.skillManager
    .getCapability()
    ?.tools.find((tool) => tool.spec.name === "load_skill");
  if (skillTool) {
    push(skillTool.spec, "skills", true);
  } else {
    push(LOAD_SKILL_FALLBACK_SPEC, "skills", false, "没有已启用的可用技能");
  }

  for (const tool of context.mcpManager.getCapability()?.tools ?? []) {
    push(tool.spec, "mcp", true);
  }

  return tools;
}
