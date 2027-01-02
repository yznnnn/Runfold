import type { VisualPalette, VisualTheme } from "./types";
import { readColorScheme, useColorScheme } from "../theme/scheme";

const FALLBACK_PALETTES: Record<VisualTheme, VisualPalette> = {
  light: {
    primary: "#0e639c",
    text: "#1f1f1f",
    muted: "#6b6b6b",
    success: "#388a34",
    warning: "#bf8803",
    danger: "#c72e2e",
    series: ["#0066bf", "#2e7d32", "#ef6c00", "#8e24aa", "#00838f"],
  },
  dark: {
    primary: "#4fc1ff",
    text: "#d4d4d4",
    muted: "#9d9d9d",
    success: "#73c991",
    warning: "#cca700",
    danger: "#f48771",
    series: ["#4fc3f7", "#81c784", "#ffb74d", "#ba68c8", "#e57373"],
  },
};

export function readVisualTheme(): VisualTheme {
  return readColorScheme();
}

/** 跟随宿主或独立视觉方案的明暗状态，供图形卡片响应主题切换 */
export function useVisualTheme(): VisualTheme {
  return useColorScheme();
}

function readCssColor(style: CSSStyleDeclaration, variable: string, fallback: string): string {
  const value = style.getPropertyValue(variable).trim();
  if (!value || value.startsWith("var(") || value === "transparent") {
    return fallback;
  }
  return value;
}

/** 优先读 --rf-* 令牌，再回退 --vscode-*，供 JS 沙箱引擎注入 PALETTE */
function readTokenColor(style: CSSStyleDeclaration, token: string, vscodeVar: string, fallback: string): string {
  return readCssColor(style, token, readCssColor(style, vscodeVar, fallback));
}

/** 从宿主 CSS 变量读取当前主题色板，供 JS 沙箱引擎注入 PALETTE */
export function readVisualPalette(theme: VisualTheme, element?: Element | null): VisualPalette {
  const fallback = FALLBACK_PALETTES[theme];
  if (typeof window === "undefined" || typeof document === "undefined") {
    return fallback;
  }
  const target = element ?? document.body;
  const style = window.getComputedStyle(target);
  const series = [
    readTokenColor(style, "--rf-chart-1", "--vscode-terminal-ansiBlue", fallback.series[0]!),
    readTokenColor(style, "--rf-chart-2", "--vscode-terminal-ansiGreen", fallback.series[1]!),
    readTokenColor(style, "--rf-chart-3", "--vscode-terminal-ansiYellow", fallback.series[2]!),
    readTokenColor(style, "--rf-chart-4", "--vscode-terminal-ansiMagenta", fallback.series[3]!),
    readTokenColor(style, "--rf-chart-5", "--vscode-terminal-ansiCyan", fallback.series[4]!),
  ];
  return {
    primary: readTokenColor(style, "--rf-primary", "--vscode-button-background", fallback.primary),
    text: readTokenColor(style, "--rf-text", "--vscode-foreground", fallback.text),
    muted: readTokenColor(style, "--rf-text-muted", "--vscode-descriptionForeground", fallback.muted),
    success: readTokenColor(style, "--rf-success", "--vscode-testing-iconPassed", fallback.success),
    warning: readTokenColor(style, "--rf-warning", "--vscode-editorWarning-foreground", fallback.warning),
    danger: readTokenColor(style, "--rf-danger", "--vscode-errorForeground", fallback.danger),
    series,
  };
}
