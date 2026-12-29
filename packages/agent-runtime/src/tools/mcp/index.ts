import type { Capability } from "@runfold/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";
import type { ResolvedCapability } from "../resolve.ts";

/** MCP 能力解析：把已连接 MCP 服务器的工具与提示词条目装配为能力 */
export function resolveMcpCapability(context: CapabilityAssemblyContext): ResolvedCapability {
  const capability = context.mcpManager.getCapability();
  if (!capability) {
    return { id: "mcp", enabled: false, tools: [] };
  }
  return {
    id: "mcp",
    enabled: true,
    capability,
    tools: capability.tools.map((tool) => ({
      spec: tool.spec,
      enabled: true,
      ...(tool.permission ? { permission: tool.permission } : {}),
    })),
  };
}

/** 仅取可执行能力定义（兼容既有调用方） */
export function createMcpCapability(context: CapabilityAssemblyContext): Capability | null {
  return resolveMcpCapability(context).capability ?? null;
}
