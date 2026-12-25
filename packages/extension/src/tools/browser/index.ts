import type { Capability } from "@native-agent/agent-core";
import type { CapabilityAssemblyContext } from "../registry.ts";
import { BROWSER_CAPABILITY_PROMPT } from "./prompt.ts";
import { createBrowserTools } from "./tools.ts";

/** 浏览器能力：未开启时返回 null；工具是会话级的，仅构建提示词时可省略 sessionId */
export function createBrowserCapability(
  context: CapabilityAssemblyContext,
): Capability | null {
  if (!context.browserEnabled) {
    return null;
  }
  const { sessionId, browserManager, ensureBrowserPanel, log } = context;
  return {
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
}
