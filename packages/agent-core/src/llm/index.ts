import type { AgentConfig } from "../types";
import type { ModelClient } from "./types";
import { MockModelClient } from "./providers/mock";
import { OpenAICompatibleModelClient } from "./providers/openai";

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
export type { ModelClient, ModelRequestOptions, ModelResponse } from "./types";
