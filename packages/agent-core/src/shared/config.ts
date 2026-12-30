import type { ModelParams } from "@runfold/llm/contract";

/** 模型来源预设 id，由 @runfold/llm 的厂商预设表解析；内核不维护厂商枚举 */
export type AgentProvider = string;

export type SearchProviderId = "off" | "deepseek";

export interface AgentConfig {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  searchProvider: SearchProviderId;
  /** 当前模型是否支持图片输入（视觉）；关闭时图片会被省略并替换为文本占位 */
  supportsVision: boolean;
  /** 模型上下文窗口大小（tokens），用于上下文预算与历史裁剪 */
  contextWindow: number;
  /** 该模型的生成参数覆盖值；缺省项不发送给上游 */
  params?: ModelParams;
}
