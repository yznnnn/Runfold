import type { VisualPalette, VisualTheme } from "./types";

export { blendHexColor, normalizeHexColor, parseCssColor } from "./palette";

/**
 * 将统一 VisualPalette 映射为 Mermaid base 主题变量（theme: "base"）。
 * 只做令牌映射，不做颜色计算，保证与 DOT / ECharts / Cytoscape 等使用完全一致的色值。
 */
export function buildMermaidThemeVariables(
  palette: VisualPalette,
  theme: VisualTheme,
): Record<string, string | number | boolean> {
  const pieColors: Record<string, string> = {};
  for (let i = 1; i <= 10; i += 1) {
    pieColors[`pie${i}`] = palette.series[(i - 1) % palette.series.length] ?? palette.primary;
  }

  return {
    darkMode: theme === "dark",
    background: palette.background,
    primaryColor: palette.nodeFill,
    primaryBorderColor: palette.nodeBorder,
    primaryTextColor: palette.text,
    secondaryColor: palette.nodeFill,
    secondaryBorderColor: palette.nodeBorder,
    secondaryTextColor: palette.text,
    tertiaryColor: palette.clusterBkg,
    tertiaryBorderColor: palette.clusterBorder,
    tertiaryTextColor: palette.text,
    textColor: palette.text,
    lineColor: palette.line,
    edgeLabelBackground: palette.edgeLabelBkg,
    clusterBkg: palette.clusterBkg,
    clusterBorder: palette.clusterBorder,
    titleColor: palette.text,

    // 时序图
    actorBkg: palette.nodeFill,
    actorBorder: palette.nodeBorder,
    actorTextColor: palette.text,
    actorLineColor: palette.line,
    signalColor: palette.line,
    signalTextColor: palette.text,
    labelBoxBkgColor: palette.surface,
    labelBoxBorderColor: palette.clusterBorder,
    labelTextColor: palette.text,
    loopTextColor: palette.text,
    noteBkgColor: palette.surface,
    noteBorderColor: palette.warning,
    noteTextColor: palette.text,
    activationBkgColor: palette.nodeFill,
    activationBorderColor: palette.primary,
    sequenceNumberColor: palette.background,

    // 类图 / ER / 状态图
    classText: palette.text,
    relationColor: palette.line,
    relationLabelBackground: palette.edgeLabelBkg,
    relationLabelColor: palette.text,
    transitionColor: palette.line,
    transitionLabelColor: palette.text,

    // 饼图按统一分类色板循环
    ...pieColors,
  };
}
