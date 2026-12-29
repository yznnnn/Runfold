import { registerRenderer } from "../registry";
import { cytoscapeRenderer } from "./cytoscape";
import { dotRenderer } from "./dot";
import { echartsRenderer } from "./echarts";
import { jsxgraphRenderer } from "./jsxgraph";
import { mermaidRenderer } from "./mermaid";
import { threeRenderer } from "./three";

registerRenderer(mermaidRenderer);
registerRenderer(dotRenderer);
registerRenderer(jsxgraphRenderer);
registerRenderer(cytoscapeRenderer);
registerRenderer(echartsRenderer);
registerRenderer(threeRenderer);

export const BUILTIN_VISUAL_LANGUAGES = [
  mermaidRenderer.language,
  dotRenderer.language,
  jsxgraphRenderer.language,
  cytoscapeRenderer.language,
  echartsRenderer.language,
  threeRenderer.language,
] as const;
