import type { ToolDefinition } from "./types.ts";

/** 能力提供给系统提示词的片段：由 buildDefaultSystemPrompt 按固定位置拼装 */
export interface CapabilityPrompt {
  /** 追加到工具清单的条目（每行一条，建议以 "- " 开头） */
  toolLines?: string[];
  /** 插入在“工作原则”之后、“输出格式”之前的规则段落 */
  rules?: string[];
  /** 追加在“输出格式”之后的补充段落，如可用技能列表 */
  sections?: string[];
}

/** 能力描述符：把一组工具与对应的提示词片段绑定，由组合根按启用条件装配 */
export interface Capability {
  id: string;
  tools: ToolDefinition[];
  prompt?: CapabilityPrompt;
}
