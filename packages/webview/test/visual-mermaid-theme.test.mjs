import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildVisualPalette,
  VISUAL_SERIES_COLORS,
} from "../src/visual/palette.ts";
import {
  blendHexColor,
  buildMermaidThemeVariables,
  normalizeHexColor,
  parseCssColor,
} from "../src/visual/mermaid-theme.ts";

test("parseCssColor 支持 hex 与 rgb/rgba 并忽略 var() 等未解析值", () => {
  assert.deepEqual(parseCssColor("#fff"), [255, 255, 255]);
  assert.deepEqual(parseCssColor("#1e1e1e"), [30, 30, 30]);
  assert.deepEqual(parseCssColor("rgb(10, 20, 30)"), [10, 20, 30]);
  assert.deepEqual(parseCssColor("rgba(10, 20, 30, 0.5)"), [10, 20, 30]);
  assert.equal(parseCssColor("var(--vscode-editor-background)"), null);
  assert.equal(normalizeHexColor("rgb(30, 30, 30)", "#000000"), "#1e1e1e");
  assert.equal(normalizeHexColor("var(--rf-surface)", "#252526"), "#252526");
});

test("blendHexColor 按比例混合前景与底色", () => {
  assert.equal(blendHexColor("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(blendHexColor("#1e1e1e", "#4fc1ff", 0), "#1e1e1e");
});

test("buildVisualPalette 为所有令牌生成 hex 色且分类色为 8 色序列", () => {
  for (const theme of ["dark", "light"]) {
    const palette = buildVisualPalette(theme, { background: "var(--vscode-editor-background)" });
    assert.equal(palette.series.length, 8);
    assert.deepEqual(palette.series, VISUAL_SERIES_COLORS[theme]);
    assert.notEqual(palette.nodeFill, palette.background);
    assert.notEqual(palette.line, palette.background);
    for (const [key, value] of Object.entries(palette)) {
      if (key === "series") {
        for (const item of value) assert.match(item, /^#[0-9a-f]{6}$/);
      } else {
        assert.match(value, /^#[0-9a-f]{6}$/, `${key} 应为 hex 颜色，实际为 ${value}`);
      }
    }
  }
});

test("buildMermaidThemeVariables 直接映射统一色板令牌，不自行计算色值", () => {
  const palette = buildVisualPalette("dark", {
    surface: "rgb(37, 37, 38)",
    background: "#1e1e1e",
    text: "#cccccc",
    muted: "#9d9d9d",
  });
  const vars = buildMermaidThemeVariables(palette, "dark");
  assert.equal(vars.darkMode, true);
  assert.equal(vars.primaryColor, palette.nodeFill);
  assert.equal(vars.primaryBorderColor, palette.nodeBorder);
  assert.equal(vars.primaryTextColor, palette.text);
  assert.equal(vars.lineColor, palette.line);
  assert.equal(vars.edgeLabelBackground, palette.edgeLabelBkg);
  assert.equal(vars.clusterBkg, palette.clusterBkg);
  assert.equal(vars.clusterBorder, palette.clusterBorder);
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value === "string") {
      assert.match(value, /^#[0-9a-f]{6}$/, `${key} 应为 hex 颜色，实际为 ${value}`);
    }
  }
});
