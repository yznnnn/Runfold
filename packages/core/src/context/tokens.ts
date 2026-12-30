import { estimateImageTokens } from "../shared/image.ts";
import type { ChatMessage } from "../shared/messages.ts";
import type { ImageAttachment, ToolSpec } from "../shared/model.ts";

const CJK_PATTERN = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u;

/** 每条消息的固定结构开销（角色、分隔符等） */
const MESSAGE_OVERHEAD_TOKENS = 4;
const TOOL_CALL_OVERHEAD_TOKENS = 8;
const TOOL_SPEC_OVERHEAD_TOKENS = 8;
/** 缺少像素尺寸时单张图片的保守估算 */
export const FALLBACK_IMAGE_TOKENS = 1024;

/** 单个字符的 token 权重：CJK 字符按 1 token，其余字符（含空白）按 4 字符/token */
export function charTokenWeight(char: string): number {
  return CJK_PATTERN.test(char) ? 1 : 0.25;
}

/**
 * 估算文本 token 数：不依赖厂商 tokenizer 的轻量启发式，
 * 英文/代码按约 4 字符 1 token，中文按约 1 字符 1 token，并计入空白字符。
 */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let tokens = 0;
  for (const char of text) {
    tokens += charTokenWeight(char);
  }
  return tokens;
}

export function estimateImageAttachmentTokens(image: ImageAttachment): number {
  if (image.width && image.height) {
    const tokens = estimateImageTokens(image.width, image.height);
    if (tokens > 0) {
      return tokens;
    }
  }
  return FALLBACK_IMAGE_TOKENS;
}

/** 估算单条消息发往模型时占用的输入 token（正文、思考、工具调用参数与图片） */
export function estimateMessageTokens(message: ChatMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.content);
  if (message.reasoning) {
    tokens += estimateTextTokens(message.reasoning);
  }
  if (message.toolCalls) {
    for (const call of message.toolCalls) {
      tokens += TOOL_CALL_OVERHEAD_TOKENS + estimateTextTokens(call.name);
      tokens += estimateTextTokens(JSON.stringify(call.arguments ?? {}));
    }
  }
  if (message.images) {
    for (const image of message.images) {
      tokens += estimateImageAttachmentTokens(image) + 2;
    }
  }
  return tokens;
}

export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

/** 估算工具定义（名称、描述与参数 schema）占用的输入 token */
export function estimateToolSpecsTokens(specs: readonly ToolSpec[]): number {
  let total = 0;
  for (const spec of specs) {
    total += TOOL_SPEC_OVERHEAD_TOKENS + estimateTextTokens(JSON.stringify(spec));
  }
  return total;
}
