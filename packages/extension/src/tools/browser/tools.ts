import type { ToolDefinition } from "@native-agent/agent-core/types";
import { createInspectionTools } from "./inspection-tools.ts";
import { createInteractionTools } from "./interaction-tools.ts";
import { BrowserToolRuntime, type BrowserToolsOptions } from "./runtime.ts";

export type { BrowserToolsOptions } from "./runtime.ts";

/** 浏览器能力工具集：页面交互工具 + 检查/会话工具，共享会话、面板与审批运行时 */
export function createBrowserTools(options: BrowserToolsOptions): ToolDefinition[] {
  const runtime = new BrowserToolRuntime(options);
  return [...createInteractionTools(runtime), ...createInspectionTools(runtime)];
}
