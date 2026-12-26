import type { Capability, ToolSpec } from "@native-agent/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";
import type { ResolvedCapability } from "../resolve.ts";

const SKILL_DISABLED_HINT = "没有已启用的可用技能";

const LOAD_SKILL_FALLBACK_SPEC: ToolSpec = {
  name: "load_skill",
  description: "按名称加载可用技能的完整说明（SKILL.md）与附带资源文件列表。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

/** 技能能力解析：把 SkillManager 中可用技能的 load_skill 工具与提示词片段装配为能力 */
export function resolveSkillsCapability(context: CapabilityAssemblyContext): ResolvedCapability {
  const capability = context.skillManager.getCapability();
  if (!capability) {
    return {
      id: "skills",
      enabled: false,
      reason: SKILL_DISABLED_HINT,
      tools: [{ spec: LOAD_SKILL_FALLBACK_SPEC, enabled: false, statusText: SKILL_DISABLED_HINT }],
    };
  }
  return {
    id: "skills",
    enabled: true,
    capability,
    tools: capability.tools.map((tool) => ({ spec: tool.spec, enabled: true })),
  };
}

/** 仅取可执行能力定义（兼容既有调用方） */
export function createSkillsCapability(context: CapabilityAssemblyContext): Capability | null {
  return resolveSkillsCapability(context).capability ?? null;
}
