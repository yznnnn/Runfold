import type { CapabilityToolInfo } from "@native-agent/protocol";
import {
  resolveCapabilities,
  type CapabilityResolutionContext,
} from "./resolve.ts";

/** 工具清单与运行时装配共用同一份能力解析上下文 */
export type ToolInventoryContext = CapabilityResolutionContext;

/**
 * 汇总当前配置下的全部工具清单（含未启用项与原因），供设置界面「工具」页展示。
 * 不再单独判断启用条件，而是直接投影 resolveCapabilities 的统一解析结果，
 * 保证清单与系统提示词、实际注册工具始终一致。
 */
export function buildToolInventory(context: ToolInventoryContext): CapabilityToolInfo[] {
  const tools: CapabilityToolInfo[] = [];
  for (const resolved of resolveCapabilities(context)) {
    for (const tool of resolved.tools) {
      tools.push({
        name: tool.spec.name,
        description: tool.spec.description,
        group: resolved.id,
        enabled: tool.enabled,
        ...(tool.spec.requiresApproval ? { requiresApproval: true } : {}),
        ...(tool.statusText ? { statusText: tool.statusText } : {}),
      });
    }
  }
  return tools;
}
