import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import markdown from "highlight.js/lib/languages/markdown";
import cpp from "highlight.js/lib/languages/cpp";
import c from "highlight.js/lib/languages/c";
import java from "highlight.js/lib/languages/java";
import csharp from "highlight.js/lib/languages/csharp";
import go from "highlight.js/lib/languages/go";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import yaml from "highlight.js/lib/languages/yaml";
import diff from "highlight.js/lib/languages/diff";
import powershell from "highlight.js/lib/languages/powershell";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import ini from "highlight.js/lib/languages/ini";
import kotlin from "highlight.js/lib/languages/kotlin";
import swift from "highlight.js/lib/languages/swift";
import php from "highlight.js/lib/languages/php";
import ruby from "highlight.js/lib/languages/ruby";
import lua from "highlight.js/lib/languages/lua";
import makefile from "highlight.js/lib/languages/makefile";
import hljs from "highlight.js/lib/core";

export const HIGHLIGHT_LANGUAGES = {
  javascript,
  typescript,
  python,
  json,
  bash,
  xml,
  css,
  markdown,
  cpp,
  c,
  java,
  csharp,
  go,
  rust,
  sql,
  yaml,
  diff,
  powershell,
  dockerfile,
  ini,
  kotlin,
  swift,
  php,
  ruby,
  lua,
  makefile,
};

export const LANGUAGE_LABELS: Record<string, string> = {
  javascript: "JavaScript",
  js: "JavaScript",
  jsx: "JSX",
  typescript: "TypeScript",
  ts: "TypeScript",
  tsx: "TSX",
  python: "Python",
  py: "Python",
  json: "JSON",
  bash: "Bash",
  sh: "Shell",
  shell: "Shell",
  zsh: "Zsh",
  xml: "XML",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  markdown: "Markdown",
  md: "Markdown",
  cpp: "C++",
  "c++": "C++",
  c: "C",
  java: "Java",
  csharp: "C#",
  cs: "C#",
  go: "Go",
  golang: "Go",
  rust: "Rust",
  rs: "Rust",
  sql: "SQL",
  yaml: "YAML",
  yml: "YAML",
  diff: "Diff",
  powershell: "PowerShell",
  ps1: "PowerShell",
  dockerfile: "Dockerfile",
  ini: "INI",
  toml: "TOML",
  kotlin: "Kotlin",
  swift: "Swift",
  php: "PHP",
  ruby: "Ruby",
  lua: "Lua",
  makefile: "Makefile",
  typst: "Typst",
  latex: "LaTeX",
  tex: "TeX",
  text: "Text",
  plaintext: "Text",
};

/** Mermaid 轻量语法定义，用于图形卡片「代码」视图的语法高亮 */
const mermaidLanguage = () => ({
  name: "Mermaid",
  keywords: {
    keyword:
      "flowchart graph sequenceDiagram stateDiagram stateDiagram-v2 classDiagram erDiagram mindmap gantt pie journey subgraph end participant actor loop alt else opt par and rect note over left of right direction TD TB LR RL BT click classDef class style linkStyle accTitle accDescr",
  },
  contains: [
    { className: "comment", begin: /%%/, end: /$/ },
    { className: "string", begin: /"[^"]*"/ },
    {
      className: "symbol",
      begin: /---|-->|-.->|==>|->>|-->>|--x|--o|--\|/,
      relevance: 0,
    },
    { className: "type", begin: /\[[^\]]*\]|\{[^}]*\}|\(\([^)]*\)\)/ },
  ],
});

/** Graphviz DOT 轻量语法定义 */
const dotLanguage = () => ({
  name: "DOT",
  keywords: {
    keyword: "strict graph digraph subgraph node edge",
    literal: "true false",
  },
  contains: [
    hljs.C_LINE_COMMENT_MODE,
    hljs.C_BLOCK_COMMENT_MODE,
    { className: "string", begin: /"/, end: /"/ },
    { className: "symbol", begin: /->|--/ },
    { className: "attr", begin: /\[[^\]]*\]/ },
  ],
});

let visualHighlighterRegistered = false;
function ensureVisualHighlighter(): void {
  if (visualHighlighterRegistered) {
    return;
  }
  visualHighlighterRegistered = true;
  for (const [name, language] of Object.entries(HIGHLIGHT_LANGUAGES)) {
    hljs.registerLanguage(name, language as never);
  }
  hljs.registerLanguage("mermaid", mermaidLanguage as never);
  hljs.registerLanguage("dot", dotLanguage as never);
}

function escapeHtmlSource(source: string): string {
  return source
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** 对图形卡片源码视图做语法高亮；未知语言回退为纯文本转义 */
export function highlightVisualCode(code: string, language?: string): string {
  ensureVisualHighlighter();
  const normalized = language?.trim().toLowerCase();
  if (normalized && hljs.getLanguage(normalized)) {
    try {
      return hljs.highlight(code, { language: normalized, ignoreIllegals: true }).value;
    } catch {
      // 高亮失败时回退纯文本
    }
  }
  return escapeHtmlSource(code);
}
