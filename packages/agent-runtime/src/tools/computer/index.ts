import type { Capability } from "@runfold/agent-core";
import type { CapabilityResolutionContext, ResolvedCapability } from "../resolve.ts";
import { COMPUTER_CAPABILITY_PROMPT } from "./prompt.ts";
import { computerToolSpecs, getComputerToolPermission } from "./specs.ts";
import { createComputerTools } from "./tools.ts";

const COMPUTER_DISABLED_HINT = "在「能力管理」中开启电脑控制后可用";
const COMPUTER_PLATFORM_HINT = "当前版本仅支持 Windows 桌面控制";

export function resolveComputerCapability(
  context: CapabilityResolutionContext,
): ResolvedCapability {
  const platformSupported =
    context.computerManager?.getStatus().platformSupported ?? process.platform === "win32";
  const enabled =
    context.computerEnabled === true && Boolean(context.computerManager) && platformSupported;
  const statusText = !platformSupported
    ? COMPUTER_PLATFORM_HINT
    : context.computerEnabled !== true
      ? COMPUTER_DISABLED_HINT
      : !context.computerManager
        ? "电脑驱动管理服务未就绪"
        : undefined;

  const visionHint =
    enabled && !context.config.supportsVision
      ? "当前模型未启用图片输入，将主要依赖 UIA 文本树，建议开启视觉模型"
      : undefined;

  const tools = computerToolSpecs.map((spec) => ({
    spec,
    enabled,
    permission: getComputerToolPermission(spec.name),
    ...((statusText ?? visionHint)
      ? { statusText: statusText ?? visionHint }
      : {}),
  }));

  if (!enabled) {
    return {
      id: "computer",
      enabled: false,
      reason: statusText ?? COMPUTER_DISABLED_HINT,
      tools,
    };
  }

  const capability: Capability = {
    id: "computer",
    tools: context.sessionId
      ? createComputerTools({
          manager: context.computerManager!,
          sessionId: context.sessionId,
          supportsVision: context.config.supportsVision,
        })
      : [],
    prompt: COMPUTER_CAPABILITY_PROMPT,
  };
  return { id: "computer", enabled: true, capability, tools };
}
