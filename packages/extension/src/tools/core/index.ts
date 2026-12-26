import type { Capability } from "@native-agent/agent-core";
import type { ResolvedCapability } from "../resolve.ts";
import { CORE_RULES, CORE_TOOL_LINES } from "./prompt.ts";
import { coreTools } from "./tools.ts";

/** 内置核心能力：最小通用编程工具集与对应的提示词片段，默认启用 */
export function createCoreCapability(): Capability {
  return {
    id: "core",
    tools: coreTools,
    prompt: { toolLines: [...CORE_TOOL_LINES], rules: [...CORE_RULES] },
  };
}

export function resolveCoreCapability(): ResolvedCapability {
  const capability = createCoreCapability();
  return {
    id: "core",
    enabled: true,
    capability,
    tools: capability.tools.map((tool) => ({ spec: tool.spec, enabled: true })),
  };
}
