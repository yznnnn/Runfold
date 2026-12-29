import { test } from "node:test";
import assert from "node:assert/strict";
import { getRenderer, isVisualLanguage, normalizeVisualLanguage } from "../src/visual/registry.ts";
import { BUILTIN_VISUAL_LANGUAGES } from "../src/visual/renderers/index.ts";

test("内置渲染器注册表包含全部图形类型且标签小写归一", () => {
  assert.deepEqual(
    [...BUILTIN_VISUAL_LANGUAGES].sort(),
    [
      "runfoldviz-cytoscape",
      "runfoldviz-dot",
      "runfoldviz-echarts",
      "runfoldviz-jsxgraph",
      "runfoldviz-mermaid",
      "runfoldviz-smiles",
      "runfoldviz-three",
    ],
  );
  const mermaid = getRenderer("runfoldViz-mermaid");
  const jsxgraph = getRenderer("RUNFOLDVIZ-JSXGRAPH");
  const dot = getRenderer("runfoldViz-dot");
  const smiles = getRenderer("runfoldViz-smiles");
  const cytoscape = getRenderer("runfoldViz-cytoscape");
  const echarts = getRenderer("runfoldViz-echarts");
  const three = getRenderer("runfoldViz-three");
  assert.equal(mermaid?.label, "Mermaid");
  assert.equal(jsxgraph?.label, "JSXGraph");
  assert.equal(dot?.label, "Graphviz DOT");
  assert.equal(smiles?.label, "SMILES");
  assert.equal(cytoscape?.label, "Cytoscape");
  assert.equal(echarts?.label, "ECharts");
  assert.equal(three?.label, "Three.js");
  assert.equal(mermaid?.codeLanguage, "mermaid");
  assert.equal(jsxgraph?.supportsInteractiveZoom, true);
});

test("isVisualLanguage 识别专用前缀且未知类型不命中渲染器", () => {
  assert.equal(isVisualLanguage("runfoldViz-mermaid"), true);
  assert.equal(isVisualLanguage("RUNFOLDVIZ-JSXGRAPH"), true);
  assert.equal(isVisualLanguage("mermaid"), false);
  assert.equal(isVisualLanguage("svg"), false);
  assert.equal(getRenderer("runfoldViz-unknown"), undefined);
  assert.equal(normalizeVisualLanguage("  RunfoldViz-Mermaid "), "runfoldviz-mermaid");
});
