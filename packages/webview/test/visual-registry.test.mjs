import { test } from "node:test";
import assert from "node:assert/strict";
import { getRenderer, isVisualLanguage, normalizeVisualLanguage } from "../src/visual/registry.ts";
import { BUILTIN_VISUAL_LANGUAGES } from "../src/visual/renderers/index.ts";

test("内置渲染器注册表包含 mermaid 与 jsxgraph 且标签小写归一", () => {
  assert.deepEqual(
    [...BUILTIN_VISUAL_LANGUAGES].sort(),
    ["runfoldviz-jsxgraph", "runfoldviz-mermaid"],
  );
  const mermaid = getRenderer("runfoldViz-mermaid");
  const jsxgraph = getRenderer("RUNFOLDVIZ-JSXGRAPH");
  assert.equal(mermaid?.label, "Mermaid");
  assert.equal(jsxgraph?.label, "JSXGraph");
  assert.equal(mermaid?.language, "runfoldviz-mermaid");
});

test("isVisualLanguage 识别专用前缀且未知类型不命中渲染器", () => {
  assert.equal(isVisualLanguage("runfoldViz-mermaid"), true);
  assert.equal(isVisualLanguage("RUNFOLDVIZ-JSXGRAPH"), true);
  assert.equal(isVisualLanguage("mermaid"), false);
  assert.equal(isVisualLanguage("svg"), false);
  assert.equal(getRenderer("runfoldViz-unknown"), undefined);
  assert.equal(normalizeVisualLanguage("  RunfoldViz-Mermaid "), "runfoldviz-mermaid");
});
