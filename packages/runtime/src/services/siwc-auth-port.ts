import type { ModelMetadata, SiwcStatus } from "@runfold/llm";

/** 应用服务需要的 ChatGPT 订阅认证能力，由具体宿主的认证服务实现。 */
export interface SiwcAuthPort {
  getStatus(): Promise<SiwcStatus>;
  login(timeoutMs?: number): Promise<SiwcStatus>;
  logout(): Promise<SiwcStatus>;
  listModels(baseUrl: string): Promise<ModelMetadata[]>;
}
