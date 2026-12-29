import { createSandboxRenderer } from "./sandbox-adapter";

export const echartsRenderer = createSandboxRenderer({
  language: "runfoldviz-echarts",
  label: "ECharts",
  templateFile: "echarts-frame.mjs",
  supportsInteractiveZoom: true,
  codeLanguage: "javascript",
});
