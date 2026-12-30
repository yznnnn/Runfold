import type { ToolSpec } from "../shared/model.ts";
import type { ToolDefinition } from "./types.ts";

/**
 * 工具注册表端口：内核只依赖这两个只读操作，不关心工具来自内置还是外部能力。
 * 具体实现（能力聚合、动态刷新）由宿主侧 toolkit 提供。
 */
export interface ToolRegistry {
  /** 当前可用工具的快照 */
  list(): readonly ToolDefinition[];
  /** 按名称解析工具；未找到返回 undefined */
  get(name: string): ToolDefinition | undefined;
}

/**
 * 单个 Step 冻结的工具快照：模型看到的 specs 与实际可执行的工具定义来自同一份快照，
 * 避免运行中途能力刷新导致“广告的定义”和“执行的实现”不一致。
 */
export interface ToolSnapshot {
  specs: ToolSpec[];
  get(name: string): ToolDefinition | undefined;
}

/** 从注册表冻结一份只读工具快照 */
export function createToolSnapshot(registry: ToolRegistry): ToolSnapshot {
  const tools = registry.list();
  const byName = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    byName.set(tool.spec.name, tool);
  }
  return {
    specs: tools.map((tool) => tool.spec),
    get: (name) => byName.get(name),
  };
}
