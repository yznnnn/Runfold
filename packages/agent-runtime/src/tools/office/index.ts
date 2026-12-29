import type { Capability } from "@runfold/agent-core";
import type { CapabilityResolutionContext, ResolvedCapability } from "../resolve.ts";
import { OFFICE_CAPABILITY_PROMPT } from "./prompt.ts";
import { officeToolSpecs } from "./specs.ts";
import { createOfficeTools } from "./tools.ts";

/** Office 文档能力：默认启用，提供 L1 读写/渲染、L2 提案、L3 实时协同工具 */
export function resolveOfficeCapability(
  context: CapabilityResolutionContext,
): ResolvedCapability {
  const tools = officeToolSpecs.map((spec) => ({ spec, enabled: true }));
  const capability: Capability = {
    id: "office",
    tools: createOfficeTools(context.officeManager),
    prompt: OFFICE_CAPABILITY_PROMPT,
  };
  return { id: "office", enabled: true, capability, tools };
}
