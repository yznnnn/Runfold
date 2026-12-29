export type ComputerPanelStatus =
  | "idle"
  | "streaming"
  | "paused"
  | "takeover"
  | "unavailable"
  | "error";

export interface ComputerPanelStateEvent {
  type: "state";
  status: ComputerPanelStatus;
  takeover: boolean;
  /** 物理桌面原生像素宽（用于状态栏分辨率展示） */
  screenWidth?: number;
  /** 物理桌面原生像素高 */
  screenHeight?: number;
  message?: string;
  error?: string;
}

export type ComputerPanelEvent =
  | ComputerPanelStateEvent
  | { type: "frame"; image: string; width: number; height: number; seq: number; mime: string }
  | { type: "action"; label: string; x?: number; y?: number; status: "start" | "done" | "error" }
  | { type: "closed" };

export type ComputerPanelCommand =
  | { type: "ready" }
  | { type: "resize"; width: number; height: number; dpr?: number }
  | { type: "takeover"; enabled: boolean }
  | { type: "stop" }
  | {
      type: "mouse";
      action: "move" | "down" | "up";
      x: number;
      /** 最新一帧图片像素坐标（非 CSS 像素或前端缩放后坐标） */
      y: number;
      button?: "left" | "middle" | "right";
      clickCount?: number;
    }
  | { type: "wheel"; deltaX: number; deltaY: number; x: number; y: number }
  | { type: "key"; key: string; modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift"> }
  | { type: "text"; text: string };
