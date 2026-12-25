import type { ChatMessage, ToolSpec } from "@native-agent/agent-core";

/** 统一的模型请求调试日志：由宿主在开启调试开关时注入 debug 回调 */
export function logModelRequest(
  debug: ((line: string) => void) | undefined,
  model: string,
  messages: ChatMessage[],
  tools: ToolSpec[],
): void {
  if (!debug) {
    return;
  }
  const system = messages.find((message) => message.role === "system");
  const systemText = typeof system?.content === "string" ? system.content : "";
  debug(
    `[model request] model=${model} messages=${messages.length} tools=${tools.length} roles=${messages
      .map((message) => message.role)
      .join(",")} systemChars=${systemText.length}\n----- system prompt -----\n${systemText}\n----- end system prompt -----`,
  );
}
