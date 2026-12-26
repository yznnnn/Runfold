import type { Element, ElementContent, Root } from "hast";
import { createElement, textOf } from "./hast";

/** 超过该行数的代码块默认折叠，避免长代码撑长对话页面（与 styles.css 中的折叠高度保持一致） */
export const CODE_BLOCK_COLLAPSE_LINES = 20;

/** 去掉代码块末尾多余的一个换行，保证行号与可见行数一致 */
function stripTrailingNewline(node: ElementContent): void {
  if (node.type === "element") {
    const last = node.children[node.children.length - 1];
    if (last) stripTrailingNewline(last);
    return;
  }
  if (node.type === "text") {
    if (node.value.endsWith("\r\n")) {
      node.value = node.value.slice(0, -2);
    } else if (node.value.endsWith("\n")) {
      node.value = node.value.slice(0, -1);
    }
  }
}

/** 为 Markdown 代码块包装行号栏（不修改高亮后的代码内容） */
export function rehypeCodeBlockLabels() {
  return (tree: Root) => {
    const walk = (node: Root | Element) => {
      if (!node.children) return;
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        if (child.type !== "element") continue;
        if (child.tagName === "pre" && child.children.length === 1) {
          const code = child.children[0];
          if (code.type === "element" && code.tagName === "code") {
            stripTrailingNewline(code);
            const lineCount = textOf(code).split("\n").length;
            const gutter = createElement(
              "pre",
              { className: ["code-block-gutter"], ariaHidden: "true" },
              [{ type: "text", value: Array.from({ length: lineCount }, (_, n) => String(n + 1)).join("\n") }],
            );
            const body = createElement("div", { className: ["code-block-body"] }, [gutter, child]);
            node.children[i] = createElement("div", { className: ["code-block"] }, [body]);
            continue;
          }
        }
        walk(child);
      }
    };
    walk(tree);
  };
}

export function findCodeElement(node: Element | undefined): Element | undefined {
  if (!node) return undefined;
  if (node.tagName === "code") return node;
  for (const child of node.children) {
    if (child.type === "element") {
      const found = findCodeElement(child);
      if (found) return found;
    }
  }
  return undefined;
}

export function classNamesOf(node: Element | undefined): string[] {
  const value: unknown = node?.properties.className;
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}
