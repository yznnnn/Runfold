/** 浏览器面板（extension 宿主 ↔ webview 投影视图）双向协议 */

export type BrowserStatus = "running" | "idle" | "error";

export type BrowserActionKind =
  | "navigate"
  | "click"
  | "type"
  | "select"
  | "press"
  | "wait"
  | "screenshot"
  | "back"
  | "forward"
  | "reload"
  | "tabs"
  | "dialog";

export type BrowserActionStatus = "start" | "done" | "error";

export type BrowserPanelEvent =
  | { type: "state"; url: string; title: string; status: BrowserStatus; error?: string }
  | { type: "frame"; image: string; width: number; height: number; seq: number; mime?: string }
  | {
      type: "action";
      kind: BrowserActionKind;
      label: string;
      x?: number;
      y?: number;
      status: BrowserActionStatus;
    }
  | { type: "closed" };

export type BrowserMouseButton = "left" | "middle" | "right";

export type BrowserModifierKey = "Alt" | "Control" | "Meta" | "Shift";

export type BrowserPanelCommand =
  | { type: "ready" }
  | { type: "frame_ack"; seq: number }
  | { type: "resize"; width: number; height: number; dpr?: number }
  | { type: "navigate"; url: string }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "takeover"; enabled: boolean }
  | {
      type: "mouse";
      action: "move" | "down" | "up";
      x: number;
      y: number;
      button?: BrowserMouseButton;
      clickCount?: number;
    }
  | { type: "wheel"; deltaX: number; deltaY: number; x: number; y: number }
  | { type: "key"; key: string; modifiers?: BrowserModifierKey[] }
  | { type: "text"; text: string };
