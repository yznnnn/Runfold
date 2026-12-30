import type { ComputerPanelCommand } from "@runfold/protocol";
import {
  imageToDesktopPoint,
  type DesktopFrameGeometry,
} from "./coordinates.ts";

const DESKTOP_TARGET = { kind: "desktop", display_id: "primary" };

const KEY_NAME_MAP: Record<string, string> = {
  " ": "space",
  Spacebar: "space",
  Enter: "enter",
  Escape: "escape",
  Backspace: "backspace",
  Delete: "delete",
  Tab: "tab",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  Insert: "insert",
  CapsLock: "capslock",
  NumLock: "numlock",
};

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);

export function normalizeModifiers(modifiers: unknown): string[] {
  if (!Array.isArray(modifiers)) {
    return [];
  }
  const result: string[] = [];
  for (const mod of modifiers) {
    const mapped =
      mod === "Control" ? "ctrl" : mod === "Alt" ? "alt" : mod === "Shift" ? "shift" : mod === "Meta" ? "win" : undefined;
    if (mapped && !result.includes(mapped)) {
      result.push(mapped);
    }
  }
  return result;
}

export function normalizeCuaKey(key: unknown): string | undefined {
  if (typeof key !== "string" || !key) {
    return undefined;
  }
  if (MODIFIER_KEYS.has(key)) {
    return undefined;
  }
  if (KEY_NAME_MAP[key]) {
    return KEY_NAME_MAP[key];
  }
  if (/^F\d{1,2}$/i.test(key)) {
    return key.toLowerCase();
  }
  if (key.length === 1) {
    return key.toLowerCase();
  }
  return key.toLowerCase();
}

export interface MappedUpstreamCall {
  tool: string;
  args: Record<string, unknown>;
}

type InputCommand = Extract<
  ComputerPanelCommand,
  { type: "mouse" | "wheel" | "key" | "text" }
>;

/**
 * 把人工接管面板的输入命令映射为 Cua 上游工具调用（全部换算为桌面原生像素坐标）。
 * 鼠标点击在 pointerup 时一次性下发，拖拽则映射为 drag，避免任何跨调用的鼠标按键按住残留。
 */
export class ComputerPanelInputMapper {
  private pendingDown?: { x: number; y: number; button: "left" | "middle" | "right" };

  reset(): void {
    this.pendingDown = undefined;
  }

  map(command: InputCommand, geometry: DesktopFrameGeometry): MappedUpstreamCall[] {
    switch (command.type) {
      case "mouse": {
        if (!Number.isFinite(command.x) || !Number.isFinite(command.y)) {
          return [];
        }
        const point = imageToDesktopPoint(command.x, command.y, geometry);
        const button =
          command.button === "right" || command.button === "middle" ? command.button : "left";
        if (command.action === "move") {
          return [
            {
              tool: "hover",
              args: {
                x: point.x,
                y: point.y,
                target: DESKTOP_TARGET,
                delivery_mode: "foreground",
              },
            },
          ];
        }
        if (command.action === "down") {
          this.pendingDown = { ...point, button };
          return [];
        }
        const start = this.pendingDown ?? { ...point, button };
        this.pendingDown = undefined;
        const distance = Math.hypot(point.x - start.x, point.y - start.y);
        if (distance > 6) {
          return [
            {
              tool: "drag",
              args: {
                from_x: start.x,
                from_y: start.y,
                to_x: point.x,
                to_y: point.y,
                duration_ms: 250,
                target: DESKTOP_TARGET,
              },
            },
          ];
        }
        const rawCount = command.clickCount;
        const count =
          typeof rawCount === "number" && Number.isInteger(rawCount)
            ? Math.max(1, Math.min(3, rawCount))
            : 1;
        return [
          {
            tool: "click",
            args: {
              x: point.x,
              y: point.y,
              button,
              count,
              target: DESKTOP_TARGET,
              delivery_mode: "foreground",
            },
          },
        ];
      }
      case "wheel": {
        const dx = Number.isFinite(command.deltaX) ? command.deltaX : 0;
        const dy = Number.isFinite(command.deltaY) ? command.deltaY : 0;
        if (dx === 0 && dy === 0) {
          return [];
        }
        const horizontal = Math.abs(dx) > Math.abs(dy);
        const dominant = horizontal ? dx : dy;
        const direction = horizontal ? (dominant < 0 ? "left" : "right") : dominant < 0 ? "up" : "down";
        const amount = Math.max(1, Math.min(10, Math.round(Math.abs(dominant) / 100)));
        const point = imageToDesktopPoint(command.x, command.y, geometry);
        return [
          {
            tool: "scroll",
            args: {
              direction,
              amount,
              x: point.x,
              y: point.y,
              target: DESKTOP_TARGET,
              delivery_mode: "foreground",
            },
          },
        ];
      }
      case "key": {
        const key = normalizeCuaKey(command.key);
        if (!key) {
          return [];
        }
        const modifiers = normalizeModifiers(command.modifiers);
        return [
          {
            tool: "press_key",
            args: {
              key,
              ...(modifiers.length > 0 ? { modifiers } : {}),
              target: DESKTOP_TARGET,
              delivery_mode: "foreground",
            },
          },
        ];
      }
      case "text": {
        if (!command.text) {
          return [];
        }
        return [
          {
            tool: "type_text",
            args: {
              text: command.text,
              literal: true,
              target: DESKTOP_TARGET,
              delivery_mode: "foreground",
            },
          },
        ];
      }
      default:
        return [];
    }
  }
}
