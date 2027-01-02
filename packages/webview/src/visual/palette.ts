import type { VisualPalette, VisualTheme } from "./types";

type Rgb = [number, number, number];

/** 解析 #rgb / #rrggbb / rgb() / rgba() 颜色，无法解析（如 var()）时返回 null */
export function parseCssColor(value: string): Rgb | null {
  const raw = value.trim();
  if (raw.startsWith("#")) {
    const hex = raw.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      return [r, g, b].every(Number.isFinite) ? [r, g, b] : null;
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return [r, g, b].every(Number.isFinite) ? [r, g, b] : null;
    }
    return null;
  }
  const match = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)/i.exec(raw);
  if (match) {
    const rgb: Rgb = [
      Math.min(255, Math.round(Number(match[1]))),
      Math.min(255, Math.round(Number(match[2]))),
      Math.min(255, Math.round(Number(match[3]))),
    ];
    return rgb.every(Number.isFinite) ? rgb : null;
  }
  return null;
}

function toHex(rgb: Rgb): string {
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/** 统一归一为 #rrggbb（避免 CSS var 或 rgb() 进入引擎 themeVariables） */
export function normalizeHexColor(value: unknown, fallback: string): string {
  const rgb = typeof value === "string" ? parseCssColor(value) : null;
  return rgb ? toHex(rgb) : fallback;
}

/** 按底色亮度选择黑/白文字色，保证彩色实心节点上的标签可读 */
export function contrastTextColor(background: string): string {
  const rgb = parseCssColor(background) ?? [0, 0, 0];
  const toLinear = (channel: number): number => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
  return luminance > 0.25 ? "#1e1e1e" : "#ffffff";
}

/** 将前景色按 alpha 叠到底色上（等价 color-mix(in srgb, fg ratio%, bg)），返回 #rrggbb */
export function blendHexColor(background: string, foreground: string, alpha: number): string {
  const bg = parseCssColor(background) ?? [30, 30, 30];
  const fg = parseCssColor(foreground) ?? [128, 128, 128];
  const ratio = Math.min(1, Math.max(0, alpha));
  const mix = (from: number, to: number): number => Math.round(from + (to - from) * ratio);
  return toHex([mix(bg[0], fg[0]), mix(bg[1], fg[1]), mix(bg[2], fg[2])]);
}

/**
 * 分类色序列：基于 Catppuccin 官方 Mocha / Latte 色板，按色相与冷暖交错排序（参考 Okabe-Ito 色盲友好原则），
 * 暗色用 Mocha 柔和明度、亮色用 Latte 深一度色值保证白底可读性，共 8 色。
 */
export const VISUAL_SERIES_COLORS: Record<VisualTheme, string[]> = {
  dark: [
    "#89b4fa", // blue
    "#fab387", // peach
    "#a6e3a1", // green
    "#cba6f7", // mauve
    "#89dceb", // sky
    "#f9e2af", // yellow
    "#94e2d5", // teal
    "#f38ba8", // red
  ],
  light: [
    "#1e66f5", // blue
    "#fe640b", // peach
    "#40a02b", // green
    "#8839ef", // mauve
    "#04a5e5", // sky
    "#df8e1d", // yellow
    "#179299", // teal
    "#d20f39", // red
  ],
};

const FALLBACK_BASE: Record<
  VisualTheme,
  { background: string; surface: string; text: string; primary: string; success: string; warning: string; danger: string }
> = {
  dark: {
    background: "#1e1e1e",
    surface: "#252526",
    text: "#d4d4d4",
    primary: "#3794ff",
    success: "#73c991",
    warning: "#d7ba7d",
    danger: "#f48771",
  },
  light: {
    background: "#ffffff",
    surface: "#f3f3f3",
    text: "#1f1f1f",
    primary: "#0e639c",
    success: "#388a34",
    warning: "#bf8803",
    danger: "#c72e2e",
  },
};

export interface VisualPaletteInput {
  background?: string;
  surface?: string;
  text?: string;
  muted?: string;
  primary?: string;
  success?: string;
  warning?: string;
  danger?: string;
}

/**
 * 唯一色板派生入口：以画布背景 bg 与前景文字 fg 为基底按比例混合出节点、描边、连线、子图等层级，
 * 配色比例参考 beautiful-mermaid 的双色派生模型；所有渲染器只消费该结果，不再各自定义默认色。
 */
export function buildVisualPalette(
  theme: VisualTheme,
  input: VisualPaletteInput = {},
): VisualPalette {
  const fallback = FALLBACK_BASE[theme];
  const isDark = theme === "dark";
  const background = normalizeHexColor(input.background, fallback.background);
  const surface = normalizeHexColor(input.surface, fallback.surface);
  const text = normalizeHexColor(input.text, fallback.text);
  const primary = normalizeHexColor(input.primary, fallback.primary);
  const muted = normalizeHexColor(
    input.muted,
    blendHexColor(background, text, isDark ? 0.68 : 0.62),
  );
  const success = normalizeHexColor(input.success, fallback.success);
  const warning = normalizeHexColor(input.warning, fallback.warning);
  const danger = normalizeHexColor(input.danger, fallback.danger);

  return {
    primary,
    text,
    muted,
    background,
    surface,
    line: blendHexColor(background, text, isDark ? 0.62 : 0.56),
    nodeFill: blendHexColor(surface, primary, isDark ? 0.13 : 0.06),
    nodeBorder: blendHexColor(surface, primary, isDark ? 0.62 : 0.52),
    border: blendHexColor(background, text, isDark ? 0.14 : 0.11),
    clusterBkg: blendHexColor(background, text, isDark ? 0.04 : 0.03),
    clusterBorder: blendHexColor(background, text, isDark ? 0.2 : 0.17),
    edgeLabelBkg: background,
    success,
    warning,
    danger,
    series: [...VISUAL_SERIES_COLORS[theme]],
  };
}
