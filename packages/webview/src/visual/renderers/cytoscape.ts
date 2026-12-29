import { createSandboxRenderer } from "./sandbox-adapter";

export const cytoscapeRenderer = createSandboxRenderer({
  language: "runfoldviz-cytoscape",
  label: "Cytoscape",
  templateFile: "cytoscape-frame.mjs",
  supportsInteractiveZoom: true,
  codeLanguage: "javascript",
});
