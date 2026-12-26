import { Fragment, type RefObject } from "react";
import type { UiMessage } from "../state";
import { MessageView } from "./MessageView";

interface MessageListProps {
  messages: UiMessage[];
  listRef: RefObject<HTMLDivElement | null>;
  onScroll?: () => void;
}

/** 消息区域：空态引导、用户/助手消息与回合分割线 */
export function MessageList({ messages, listRef, onScroll }: MessageListProps) {
  return (
    <div className="messages" ref={listRef} onScroll={onScroll}>
      {messages.length === 0 && (
        <div className="empty-state">
          <h3>Native Agent POC</h3>
          <p>在下方输入任务，Agent 会读取工作区、调用工具并在需要时向你申请审批。</p>
          <p>
            默认使用 Mock 模型离线演示完整链路：read_file、write_file、edit_file、run_command。
          </p>
          <p>开启联网搜索后可使用 web_search、web_fetch 获取实时信息，回答会附带来源链接。</p>
          <p>在左侧“模型设置”中可切换为 OpenAI 兼容模型并配置联网搜索。</p>
          <p>
            在资源管理器中右键文件，或在编辑器选区上右键（快捷键 Ctrl+Alt+L / Cmd+Alt+L），可把文件或选中行添加到输入区作为上下文。
          </p>
        </div>
      )}
      {messages.map((message, index) => (
        <Fragment key={message.id}>
          {message.role === "user" && index > 0 && (
            <div className="turn-divider" aria-hidden="true">
              <span className="turn-divider-line" />
              <span className="turn-divider-dot" />
              <span className="turn-divider-line" />
            </div>
          )}
          <MessageView message={message} />
        </Fragment>
      ))}
    </div>
  );
}
