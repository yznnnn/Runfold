import type { VisualPalette, VisualTheme } from "./types";
import { buildVisualPalette } from "./palette";
import { readColorScheme, useColorScheme } from "../theme/scheme";

export function readVisualTheme(): VisualTheme {
  return readColorScheme();
}

/** 跟随宿主或独立视觉方案的明暗状态，供图形组件响应主题切换 */
export function useVisualTheme(): VisualTheme {
  return useColorScheme();
}

function readCssColor(style: CSSStyleDeclaration, variable: string): string {
  const value = style.getPropertyValue(variable).trim();
  if (!value || value.startsWith("var(") || value === "transparent") {
    return "";
  }
  return value;
}

export interface VisualTypography {
  /** 会话正文字号（px 数值） */
  fontSize: number;
  /** 会话正文无衬线字体栈 */
  fontFamily: string;
}

/** 读取图形容器继承到的会话正文字体与字号，保证图内文字大小与聊天一致 */
export function readVisualTypography(element?: Element | null): VisualTypography {
  const fallback: VisualTypography = {
    fontSize: 13,
    fontFamily: '"Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  };
  if (typeof window === "undefined" || typeof document === "undefined") {
    return fallback;
  }
  const style = window.getComputedStyle(element ?? document.body);
  const parsed = Number.parseFloat(style.fontSize);
  return {
    fontSize: Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 10) / 10 : fallback.fontSize,
    fontFamily: style.fontFamily.trim() || fallback.fontFamily,
  };
}

/**
 * 读取当前会话视觉色板（所有 visual 渲染器与沙箱 PALETTE 的统一来源）：
 * 以 VS Code 实际注入在元素上的 --vscode-* 编辑器色为基础，交给 buildVisualPalette 统一派生；
 * 独立视觉方案（根节点 data-rf-theme 非空）优先消费 --rf-* 令牌覆盖值。
 */
export function readVisualPalette(theme: VisualTheme, element?: Element | null): VisualPalette {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return buildVisualPalette(theme);
  }
  const target = element ?? document.body;
  const style = window.getComputedStyle(target);
  const customScheme = Boolean(document.documentElement.getAttribute("data-rf-theme"));
  const pick = (token: string, vscodeVar: string, fallbackVar = ""): string => {
    const tokenValue = readCssColor(style, token);
    const vscodeValue = readCssColor(style, vscodeVar);
    const fallbackValue = fallbackVar ? readCssColor(style, fallbackVar) : "";
    if (customScheme) {
      return tokenValue || vscodeValue || fallbackValue;
    }
    return vscodeValue || fallbackValue || tokenValue;
  };
  return buildVisualPalette(theme, {
    background: pick("--rf-bg", "--vscode-editor-background"),
    surface: pick("--rf-surface", "--vscode-editorWidget-background", "--vscode-editor-background"),
    text: pick("--rf-text", "--vscode-editor-foreground", "--vscode-foreground"),
    muted: pick("--rf-text-muted", "--vscode-descriptionForeground"),
    // 链接前景色天然为「在编辑器底色上高对比可读」而设计，比深蓝按钮底色更适合做图形主色与节点描边
    primary: customScheme
      ? pick("--rf-primary", "--vscode-button-background")
      : readCssColor(style, "--vscode-textLink-foreground") || pick("--rf-primary", "--vscode-button-background"),
    success: pick("--rf-success", "--vscode-testing-iconPassed"),
    warning: pick("--rf-warning", "--vscode-editorWarning-foreground"),
    danger: pick("--rf-danger", "--vscode-errorForeground"),
  });
}
