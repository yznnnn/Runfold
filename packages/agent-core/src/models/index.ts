import type { AgentConfig, ModelClient } from "../types";
import { MockModelClient } from "./mock";
import { OpenAICompatibleModelClient } from "./openai";

export function createModelClient(
  config: AgentConfig,
  apiKey?: string,
  debug?: (line: string) => void,
): ModelClient {
  if (config.provider === "mock") {
    return new MockModelClient();
  }
  return new OpenAICompatibleModelClient({
    baseUrl: config.baseUrl,
    apiKey,
    model: config.model,
    debug,
  });
}

export { MockModelClient, OpenAICompatibleModelClient };
