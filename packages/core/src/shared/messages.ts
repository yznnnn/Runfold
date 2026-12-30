import type { ModelMessage } from "@runfold/llm/contract";

export interface ChatMessage extends ModelMessage {
  /**
   * 内部合成消息标记：工具返回图片时追加的 user 消息，不属于用户新回合。
   * 上下文按回合裁剪时据此避免把合成消息误判为回合起点。
   */
  synthetic?: "tool_image";
}
