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
  | "tabs"
  | "dialog";

export type BrowserActionStatus = "start" | "done" | "error";

export type BrowserPanelEvent =
  | { type: "state"; url: string; title: string; status: BrowserStatus; error?: string }
  | { type: "frame"; image: string; width: number; height: number; seq: number }
  | {
      type: "action";
      kind: BrowserActionKind;
      label: string;
      x?: number;
      y?: number;
      status: BrowserActionStatus;
    }
  | { type: "closed" };

export type BrowserPanelCommand =
  | { type: "ready" }
  | { type: "frame_ack"; seq: number }
  | { type: "resize"; width: number; height: number }
  | { type: "navigate"; url: string }
  | { type: "back" }
  | { type: "reload" };
