import type { AgentConfig, Capability, ToolDefinition, ToolRegistry } from "@native-agent/agent-core";
import type { BrowserManager } from "../browser/manager";
import type { McpManager } from "../mcp/manager";
import type { SkillManager } from "../skills/manager";
import { createBrowserCapability } from "./browser/index.ts";
import { createCoreCapability } from "./core/index.ts";
import { createMcpCapability } from "./mcp/index.ts";
import { createSkillsCapability } from "./skills/index.ts";
import { createWebCapability } from "./web/index.ts";

/** 能力装配所需的外部依赖与开关：由组合根（extension）提供 */
export interface CapabilityAssemblyContext {
  config: AgentConfig;
  /** 联网搜索与网页抓取专用的搜索服务凭据，与模型 API Key 隔离 */
  searchApiKey?: string;
  /** 提供时浏览器能力会创建会话级工具；仅构建提示词时可省略 */
  sessionId?: string;
  browserEnabled: boolean;
  browserManager: BrowserManager;
  ensureBrowserPanel: (sessionId: string) => Promise<void>;
  skillManager: SkillManager;
  mcpManager: McpManager;
  log: (line: string) => void;
}

/** 基于能力列表的只读工具注册表：能力变化时由组合根更新，内核每次查询实时读取 */
export class CapabilityToolkit implements ToolRegistry {
  private capabilities: readonly Capability[];

  constructor(capabilities: readonly Capability[] = []) {
    this.capabilities = capabilities;
  }

  setCapabilities(capabilities: readonly Capability[]): void {
    this.capabilities = capabilities;
  }

  list(): readonly ToolDefinition[] {
    return this.capabilities.flatMap((capability) => capability.tools);
  }

  get(name: string): ToolDefinition | undefined {
    for (const capability of this.capabilities) {
      const tool = capability.tools.find((item) => item.spec.name === name);
      if (tool) {
        return tool;
      }
    }
    return undefined;
  }
}

/** 按固定顺序装配已启用能力：core 默认启用，其余由各自启用条件决定是否返回能力 */
export function assembleCapabilities(context: CapabilityAssemblyContext): Capability[] {
  const capabilities: Capability[] = [];
  for (const capability of [
    createCoreCapability(),
    createWebCapability(context),
    createBrowserCapability(context),
    createSkillsCapability(context),
    createMcpCapability(context),
  ]) {
    if (capability) {
      capabilities.push(capability);
    }
  }
  return capabilities;
}
