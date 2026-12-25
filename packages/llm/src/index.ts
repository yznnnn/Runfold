import type { AgentConfig, ModelClient } from "@native-agent/agent-core";
import { AnthropicModelClient } from "./providers/anthropic.ts";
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
  if (config.provider === "anthropic") {
    return new AnthropicModelClient({
      baseUrl: config.baseUrl,
      apiKey,
      model: config.model,
      debug,
    });
  }
  return new OpenAICompatibleModelClient({
    baseUrl: config.baseUrl,
    apiKey,
    model: config.model,
    debug,
  });
}

export { AnthropicModelClient, MockModelClient, OpenAICompatibleModelClient };
export type { ModelClient, ModelRequestOptions, ModelResponse } from "@native-agent/agent-core";
