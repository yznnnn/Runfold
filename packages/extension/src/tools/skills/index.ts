import type { Capability } from "@native-agent/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";

/** 技能能力：把 SkillManager 中可用技能的 load_skill 工具与提示词片段装配为能力 */
export function createSkillsCapability(
  context: CapabilityAssemblyContext,
): Capability | null {
  return context.skillManager.getCapability();
}
