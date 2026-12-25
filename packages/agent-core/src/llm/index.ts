import type { AgentConfig } from "../types.ts";
import type { ModelClient } from "./types.ts";
import { MockModelClient } from "./providers/mock.ts";
import { OpenAICompatibleModelClient } from "./providers/openai.ts";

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
export type { ModelClient, ModelRequestOptions, ModelResponse } from "./types.ts";
