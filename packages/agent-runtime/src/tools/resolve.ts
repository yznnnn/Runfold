import type { Capability, ToolPermissionMeta, ToolSpec } from "@runfold/agent-core";
import type { CapabilityAssemblyContext } from "./registry.ts";
import { resolveBrowserCapability } from "./browser/index.ts";
import { resolveComputerCapability } from "./computer/index.ts";
import { resolveCoreCapability } from "./core/index.ts";
import { resolveMcpCapability } from "./mcp/index.ts";
import { resolveOfficeCapability } from "./office/index.ts";
import { resolveSkillsCapability } from "./skills/index.ts";
import { resolveWebCapability } from "./web/index.ts";

export type CapabilityId = "core" | "web" | "browser" | "computer" | "office" | "skills" | "mcp";

/** 单个工具在本次解析结果中的启用状态与未启用原因 */
export interface ResolvedToolStatus {
  spec: ToolSpec;
  enabled: boolean;
  /** 工具定义自带的风险元数据（如 MCP 只读注解），缺省时由权限模块按工具名解析 */
  permission?: ToolPermissionMeta;
  statusText?: string;
}

/**
 * 单项能力的统一解析结果：同一份结果同时投影到
 * ① 工具注册表与系统提示词（capability）② 设置页工具清单（tools，含未启用项与原因）。
 */
export interface ResolvedCapability {
  id: CapabilityId;
  enabled: boolean;
  /** 能力整体未启用时的原因说明 */
  reason?: string;
  /** 可执行定义；未启用时为 undefined */
  capability?: Capability;
  /** 该能力下的全部工具（含未启用的只读规格），用于界面清单 */
  tools: readonly ResolvedToolStatus[];
}

/** 能力解析上下文：在装配上下文上补充浏览器运行时可用性，仅用于清单说明 */
export interface CapabilityResolutionContext extends CapabilityAssemblyContext {
  /** 浏览器运行时是否可用；缺省视为可用 */
  browserAvailable?: boolean;
  browserError?: string;
}

/**
 * 解析当前配置与运行环境下的全部能力（按 core、web、browser、skills、mcp 固定顺序）。
 * 各能力组的启用条件、工具状态与原因均在本函数链路中一次性计算，
 * 运行时装配与界面清单都只消费这份结果，不再各自判断。
 */
export function resolveCapabilities(context: CapabilityResolutionContext): ResolvedCapability[] {
  return [
    resolveCoreCapability(),
    resolveWebCapability(context),
    resolveBrowserCapability(context),
    resolveComputerCapability(context),
    resolveOfficeCapability(context),
    resolveSkillsCapability(context),
    resolveMcpCapability(context),
  ];
}
