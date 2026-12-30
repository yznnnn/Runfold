import type { ChatMessage, ImageAttachment } from "../types.ts";

/**
 * 一次用户提交：进入模型上下文的正文与图片附件。
 * 附加上下文（文件 / 选区 / Office 引用）已在运行层拼进正文，这里不再区分来源。
 */
export class UserInput {
  readonly content: string;
  readonly images: readonly ImageAttachment[];

  constructor(content: string, images: readonly ImageAttachment[] = []) {
    this.content = content;
    this.images = images;
  }

  /** 写入会话历史的 user 消息 */
  toMessage(): ChatMessage {
    return {
      role: "user",
      content: this.content,
      ...(this.images.length > 0 ? { images: [...this.images] } : {}),
    };
  }
}
