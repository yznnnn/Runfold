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
