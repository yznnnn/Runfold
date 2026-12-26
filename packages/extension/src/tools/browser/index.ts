import type { Capability } from "@native-agent/agent-core";
import type { CapabilityResolutionContext, ResolvedCapability } from "../resolve.ts";
import { BROWSER_CAPABILITY_PROMPT } from "./prompt.ts";
import { browserToolSpecs } from "./specs.ts";
import { createBrowserTools } from "./tools.ts";

const BROWSER_DISABLED_HINT = "在「工具」页开启浏览器控制后可用";
const BROWSER_UNAVAILABLE_HINT = "未检测到可用的系统浏览器";

/**
 * 浏览器能力解析：开关决定是否启用；运行时不可用不影响开关状态，
 * 但会在工具清单中标注原因。工具是会话级的，仅构建提示词时可省略 sessionId。
 */
export function resolveBrowserCapability(
  context: CapabilityResolutionContext,
): ResolvedCapability {
  const enabled = context.browserEnabled;
  const statusText = !enabled
    ? BROWSER_DISABLED_HINT
    : context.browserAvailable === false
      ? (context.browserError ?? BROWSER_UNAVAILABLE_HINT)
      : undefined;
  const tools = browserToolSpecs.map((spec) => ({
    spec,
    enabled,
    ...(statusText ? { statusText } : {}),
  }));
  if (!enabled) {
    return { id: "browser", enabled: false, reason: BROWSER_DISABLED_HINT, tools };
  }
  const { sessionId, browserManager, ensureBrowserPanel, log } = context;
  const capability: Capability = {
    id: "browser",
    tools: sessionId
      ? createBrowserTools({
          manager: browserManager,
          sessionId,
          ensurePanel: () => ensureBrowserPanel(sessionId),
          log,
        })
      : [],
    prompt: BROWSER_CAPABILITY_PROMPT,
  };
  return { id: "browser", enabled: true, capability, tools };
}

/** 仅取可执行能力定义（兼容既有调用方） */
export function createBrowserCapability(
  context: CapabilityResolutionContext,
): Capability | null {
  return resolveBrowserCapability(context).capability ?? null;
}
