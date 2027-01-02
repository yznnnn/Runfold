import cytoscape from "cytoscape";
import { contrastTextColor } from "../../palette";
import type { SandboxEngineAdapter, SandboxPalette } from "../sandbox-client";

function buildStyle(palette: SandboxPalette, fontSize: number, fontFamily: string): unknown[] {
  return [
    {
      selector: "node",
      style: {
        "background-color": palette.nodeFill,
        color: palette.text,
        label: "data(label)",
        "font-size": fontSize,
        "font-family": fontFamily,
        "text-valign": "center",
        "text-halign": "center",
        "text-wrap": "wrap",
        "text-max-width": 124,
        width: 148,
        height: 46,
        padding: "8px",
        shape: "round-rectangle",
        "border-width": 1.5,
        "border-color": palette.nodeBorder,
        "overlay-opacity": 0,
      },
    },
    {
      selector: "node[color]",
      style: {
        "background-color": "data(color)",
        color: (ele: { data: (key: string) => unknown }) =>
          contrastTextColor(String(ele.data("color") || "")),
      },
    },
    {
      selector: "node[textColor]",
      style: { color: "data(textColor)" },
    },
    {
      selector: "node[shape]",
      style: { shape: "data(shape)" },
    },
    {
      selector: "edge",
      style: {
        "curve-style": "bezier",
        "line-color": palette.line,
        "target-arrow-color": palette.line,
        "target-arrow-shape": "triangle",
        width: 1.6,
        label: "data(label)",
        "font-size": Math.max(10, Math.round(fontSize - 1)),
        "font-family": fontFamily,
        color: palette.muted,
        "text-background-color": palette.background,
        "text-background-opacity": 0.88,
        "text-background-padding": 3,
        "text-rotation": "autorotate",
        "text-margin-y": -8,
        "overlay-opacity": 0,
      },
    },
    {
      selector: "edge[color]",
      style: {
        "line-color": "data(color)",
        "target-arrow-color": "data(color)",
      },
    },
    {
      selector: "edge[textColor]",
      style: { color: "data(textColor)" },
    },
    {
      selector: ":selected",
      style: {
        "border-width": 2.5,
        "border-color": palette.primary,
      },
    },
    {
      selector: ".highlight",
      style: {
        "border-width": 2.5,
        "border-color": palette.primary,
        "line-color": palette.primary,
        "target-arrow-color": palette.primary,
      },
    },
    {
      selector: ".dimmed",
      style: { opacity: 0.25 },
    },
  ];
}

export const cytoscapeEngine: SandboxEngineAdapter = {
  create(context) {
    const container = context.container;
    container.style.position = "relative";
    container.style.width = `${context.width}px`;
    container.style.height = `${context.height}px`;
    container.style.background = "transparent";
    const cy = cytoscape({
      container,
      elements: [],
      style: buildStyle(context.palette, context.fontSize, context.fontFamily) as never,
      layout: { name: "preset" },
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      minZoom: 0.2,
      maxZoom: 4,
      boxSelectionEnabled: false,
    });

    cy.on("layoutstop select unselect data style viewport tap", context.onChange);

    return {
      bindings: { cy, cytoscape },
      snapshot() {
        const dataUrl = cy.png({
          full: true,
          scale: 2,
          bg: "transparent",
        });
        if (!dataUrl || dataUrl.length < 32) {
          throw new Error("Cytoscape 未生成画布快照");
        }
        return `<img class="visual-snapshot-img" alt="关系网络图" src="${dataUrl}">`;
      },
      afterExecute() {
        const nodes = cy.nodes();
        if (nodes.length > 0) {
          const allAtOrigin = nodes.toArray().every((node) => {
            const position = node.position();
            return Math.abs(position.x) < 0.001 && Math.abs(position.y) < 0.001;
          });
          if (allAtOrigin) {
            cy.layout({
              name: "breadthfirst",
              directed: true,
              animate: false,
              fit: true,
              padding: 36,
              spacingFactor: 1.2,
              nodeDimensionsIncludeLabels: true,
            } as never).run();
          }
        }
        if (cy.elements().length > 0) {
          cy.fit(cy.elements(), 36);
        }
      },
      resize(width, height) {
        container.style.width = `${width}px`;
        container.style.height = `${height}px`;
        cy.resize();
        if (cy.elements().length > 0) {
          cy.fit(cy.elements(), 36);
        }
      },
      dispose() {
        cy.destroy();
        container.replaceChildren();
      },
    };
  },
};
