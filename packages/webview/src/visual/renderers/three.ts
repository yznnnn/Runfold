import { createSandboxRenderer } from "./sandbox-adapter";

export const threeRenderer = createSandboxRenderer({
  language: "runfoldviz-three",
  label: "Three.js",
  templateFile: "three-frame.mjs",
  supportsInteractiveZoom: true,
  codeLanguage: "javascript",
});
