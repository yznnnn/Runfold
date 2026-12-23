import type { AgentConfig, ModelClient } from "../types";
import { MockModelClient } from "./mock";
import { OpenAICompatibleModelClient } from "./openai";

export function createModelClient(config: AgentConfig, apiKey?: string): ModelClient {
  if (config.provider === "mock") {
    return new MockModelClient();
  }
  return new OpenAICompatibleModelClient({
    baseUrl: config.baseUrl,
    apiKey,
    model: config.model,
  });
}

export { MockModelClient, OpenAICompatibleModelClient };
