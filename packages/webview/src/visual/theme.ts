import { useEffect, useState } from "react";
import type { VisualPalette, VisualTheme } from "./types";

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
  if (typeof document === "undefined") {
    return "light";
  }
  const body = document.body;
  if (body.classList.contains("vscode-dark") || body.classList.contains("vscode-high-contrast")) {
    return "dark";
  }
  if (
    body.classList.contains("vscode-light") ||
    body.classList.contains("vscode-high-contrast-light")
  ) {
    return "light";
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** 跟随 VS Code Webview 的 body 主题类，供图形卡片响应明暗主题切换 */
export function useVisualTheme(): VisualTheme {
  const [theme, setTheme] = useState<VisualTheme>(readVisualTheme);
  useEffect(() => {
    const update = () => setTheme(readVisualTheme());
    const observer = new MutationObserver(update);
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", update);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", update);
    };
  }, []);
  return theme;
}

function readCssColor(style: CSSStyleDeclaration, variable: string, fallback: string): string {
  const value = style.getPropertyValue(variable).trim();
  if (!value || value.startsWith("var(") || value === "transparent") {
    return fallback;
  }
  return value;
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
    readCssColor(style, "--vscode-terminal-ansiBlue", fallback.series[0]!),
    readCssColor(style, "--vscode-terminal-ansiGreen", fallback.series[1]!),
    readCssColor(style, "--vscode-terminal-ansiYellow", fallback.series[2]!),
    readCssColor(style, "--vscode-terminal-ansiMagenta", fallback.series[3]!),
    readCssColor(style, "--vscode-terminal-ansiCyan", fallback.series[4]!),
  ];
  return {
    primary: readCssColor(style, "--vscode-button-background", fallback.primary),
    text: readCssColor(style, "--vscode-foreground", fallback.text),
    muted: readCssColor(style, "--vscode-descriptionForeground", fallback.muted),
    success: readCssColor(style, "--vscode-testing-iconPassed", fallback.success),
    warning: readCssColor(style, "--vscode-editorWarning-foreground", fallback.warning),
    danger: readCssColor(style, "--vscode-errorForeground", fallback.danger),
    series,
  };
}
