import { useEffect, useRef, useState } from "react";
import { formatSessionTime } from "../format";
import type { SessionTurn, SessionTurnStatus } from "../session/turns";

const STATUS_LABELS: Record<SessionTurnStatus, string> = {
  done: "已完成",
  streaming: "进行中",
  error: "出错",
};

interface TurnRailProps {
  turns: SessionTurn[];
  activeTurnId: string | null;
  onSelect(turnId: string): void;
}

interface TooltipState {
  turnId: string;
  top: number;
  left: number;
}

function formatTurnMeta(turn: SessionTurn): string {
  const parts: string[] = [];
  if (turn.timestamp !== undefined) {
    parts.push(formatSessionTime(turn.timestamp));
  }
  if (turn.stepCount > 0) {
    parts.push(`${turn.stepCount} 步`);
  }
  if (turn.toolCallCount > 0) {
    parts.push(`工具调用 ${turn.toolCallCount} 次`);
  }
  return parts.join(" · ");
}

/** 左侧留白中的轮次导航轨：圆点对应每轮，悬停/聚焦浮出摘要，点击跳转 */
export function TurnRail({ turns, activeTurnId, onSelect }: TurnRailProps) {
  const railRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  // 当前轮不在轨道可视范围内时滚动轨道，保证高亮项始终可见
  useEffect(() => {
    const list = listRef.current;
    if (!list || !activeTurnId) {
      return;
    }
    const buttons = Array.from(list.querySelectorAll<HTMLElement>("[data-turn-rail-id]"));
    const active = buttons.find((button) => button.dataset.turnRailId === activeTurnId);
    if (!active) {
      return;
    }
    const top = active.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < list.scrollTop) {
      list.scrollTop = Math.max(0, top - 4);
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight + 4;
    }
  }, [activeTurnId, turns]);

  if (turns.length < 2) {
    return null;
  }

  const showTooltip = (turnId: string, element: HTMLElement) => {
    const rail = railRef.current;
    if (!rail) {
      return;
    }
    const railRect = rail.getBoundingClientRect();
    const itemRect = element.getBoundingClientRect();
    // 浮层垂直居中于标记并留出上下安全距离，避免靠近面板顶部/底部时被裁切
    const halfHeight = 56;
    const rawTop = itemRect.top + itemRect.height / 2 - railRect.top;
    const top =
      railRect.height <= halfHeight * 2
        ? railRect.height / 2
        : Math.min(Math.max(rawTop, halfHeight), railRect.height - halfHeight);
    setTooltip({
      turnId,
      top,
      left: itemRect.right - railRect.left + 10,
    });
  };

  const hideTooltip = (turnId: string) => {
    setTooltip((current) => (current && current.turnId === turnId ? null : current));
  };

  const tooltipIndex = tooltip ? turns.findIndex((turn) => turn.id === tooltip.turnId) : -1;
  const tooltipTurn = tooltipIndex >= 0 ? turns[tooltipIndex] : undefined;
  const tooltipMeta = tooltipTurn ? formatTurnMeta(tooltipTurn) : "";

  return (
    <nav className="turn-rail" ref={railRef} aria-label="会话轮次导航">
      <div className="turn-rail-list" ref={listRef} onScroll={() => setTooltip(null)}>
        {turns.map((turn, index) => {
          const isActive = turn.id === activeTurnId;
          return (
            <button
              key={turn.id}
              type="button"
              className={`turn-rail-item${isActive ? " active" : ""}`}
              data-turn-rail-id={turn.id}
              data-status={turn.status}
              aria-current={isActive ? "true" : undefined}
              aria-label={`跳到第 ${index + 1} 轮（${STATUS_LABELS[turn.status]}）：${turn.prompt}`}
              onMouseEnter={(event) => showTooltip(turn.id, event.currentTarget)}
              onMouseLeave={() => hideTooltip(turn.id)}
              onFocus={(event) => showTooltip(turn.id, event.currentTarget)}
              onBlur={() => hideTooltip(turn.id)}
              onClick={() => {
                setTooltip(null);
                onSelect(turn.id);
              }}
            >
              <span className="turn-rail-mark" aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {tooltipTurn && tooltip && (
        <div
          className="turn-rail-tip"
          role="tooltip"
          style={{ top: tooltip.top, left: tooltip.left }}
        >
          <div className={`turn-rail-tip-head ${tooltipTurn.status}`}>
            <span>第 {tooltipIndex + 1} 轮</span>
            <span>{STATUS_LABELS[tooltipTurn.status]}</span>
          </div>
          <div className="turn-rail-tip-prompt">{tooltipTurn.prompt}</div>
          {tooltipMeta && <div className="turn-rail-tip-meta">{tooltipMeta}</div>}
        </div>
      )}
    </nav>
  );
}
