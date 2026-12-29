import { createSandboxRenderer } from "./sandbox-adapter";

export const jsxgraphRenderer = createSandboxRenderer({
  language: "runfoldviz-jsxgraph",
  label: "JSXGraph",
  templateFile: "frame.mjs",
  supportsInteractiveZoom: true,
  codeLanguage: "javascript",
});
