import type { Capability } from "@native-agent/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";

/** MCP 能力：把已连接 MCP 服务器的工具与提示词条目装配为能力 */
export function createMcpCapability(context: CapabilityAssemblyContext): Capability | null {
  return context.mcpManager.getCapability();
}
