import { registerRenderer } from "../registry";
import { jsxgraphRenderer } from "./jsxgraph";
import { mermaidRenderer } from "./mermaid";

registerRenderer(mermaidRenderer);
registerRenderer(jsxgraphRenderer);

export const BUILTIN_VISUAL_LANGUAGES = [mermaidRenderer.language, jsxgraphRenderer.language] as const;
