import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import type { Element, ElementContent, Root } from "hast";
import { Check, Copy } from "lucide-react";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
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
import { formatContextDescription } from "../../agent-core/src/context";
import type { ChatContextItem } from "../../agent-core/src/types";
import { vscode } from "./vscodeApi";

const HIGHLIGHT_LANGUAGES = {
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

const LANGUAGE_LABELS: Record<string, string> = {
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

function textOf(node: ElementContent): string {
  if (node.type === "text") {
    return node.value;
  }
  if (node.type === "element") {
    return node.children.map(textOf).join("");
  }
  return "";
}

function createElement(tagName: string, properties: Element["properties"], children: ElementContent[]): Element {
  return { type: "element", tagName, properties, children };
}

const FILE_EXTENSIONS = new Set([
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "json", "jsonc",
  "html", "htm", "css", "scss", "sass", "less",
  "md", "markdown", "txt", "py", "go", "rs", "java", "kt", "kts",
  "c", "h", "cpp", "hpp", "cc", "cs", "php", "rb", "sh", "bash", "zsh",
  "ps1", "bat", "cmd", "yml", "yaml", "toml", "xml", "svg",
  "png", "jpg", "jpeg", "gif", "webp", "ico", "sql", "vue", "svelte",
  "ini", "conf", "gradle", "lock", "log",
]);

const CODE_MEMBER_OWNERS = new Set([
  "console", "window", "document", "process", "global", "globalThis",
  "math", "json", "object", "array", "string", "number", "boolean",
  "promise", "date", "regexp", "error", "req", "res", "request", "response",
  "ctx", "this", "module", "exports",
]);

function toFileContext(
  rawPath: string,
  startLine?: number,
  endLine?: number,
): ChatContextItem | null {
  let filePath = rawPath.trim().replace(/\\/g, "/");
  while (filePath.startsWith("./")) {
    filePath = filePath.slice(2);
  }
  if (!filePath || filePath.startsWith("/") || /^[A-Za-z]:/.test(filePath)) {
    return null;
  }
  if (/[\s*?<>|"'`]/.test(filePath) || filePath.includes(":")) {
    return null;
  }
  const segments = filePath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return null;
  }
  const name = segments[segments.length - 1] ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) {
    return null;
  }
  if (segments.length === 1 && CODE_MEMBER_OWNERS.has(name.slice(0, dot).toLowerCase())) {
    return null;
  }
  if (!FILE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())) {
    return null;
  }
  if (startLine !== undefined) {
    const start = Math.max(1, Math.floor(startLine));
    const end =
      endLine !== undefined ? Math.max(start, Math.floor(endLine)) : start;
    return { kind: "selection", path: filePath, startLine: start, endLine: end };
  }
  return { kind: "file", path: filePath };
}

/** 解析工作区文件引用，支持 `path`、`path:13-15`、`path#L13-L15` */
function parseFileReference(raw: string): ChatContextItem | null {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text || /^(?:https?:|mailto:|tel:|\/\/)/i.test(text)) {
    return null;
  }
  let startLine: number | undefined;
  let endLine: number | undefined;
  const hashMatch = /#L?(\d+)(?:-L?(\d+))?$/i.exec(text);
  if (hashMatch) {
    startLine = Number(hashMatch[1]);
    endLine = hashMatch[2] ? Number(hashMatch[2]) : startLine;
    text = text.slice(0, hashMatch.index);
  } else {
    const colonMatch = /:(\d+)(?:-(\d+))?$/.exec(text);
    if (colonMatch) {
      startLine = Number(colonMatch[1]);
      endLine = colonMatch[2] ? Number(colonMatch[2]) : startLine;
      text = text.slice(0, colonMatch.index);
    }
  }
  try {
    text = decodeURIComponent(text);
  } catch {
    // 忽略无法解码的 URL 编码
  }
  return toFileContext(text, startLine, endLine);
}

function fileReferenceHref(item: ChatContextItem): string {
  const href = item.path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  if (item.kind === "selection") {
    return item.startLine === item.endLine
      ? `${href}#L${item.startLine}`
      : `${href}#L${item.startLine}-L${item.endLine}`;
  }
  return href;
}

/** 把行内代码中的工作区文件路径包装成可点击链接（跳过代码块与已有链接） */
function rehypeFileLinks() {
  return (tree: Root) => {
    const walk = (node: Root | Element, inLink: boolean) => {
      if (!node.children) return;
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        if (child.type !== "element") continue;
        if (child.tagName === "pre" || child.tagName === "script" || child.tagName === "style") {
          continue;
        }
        if (child.tagName === "code" && !inLink && child.children.length > 0) {
          const item = parseFileReference(textOf(child));
          if (item) {
            node.children[i] = createElement(
              "a",
              { href: fileReferenceHref(item), className: ["file-link"] },
              [child],
            );
            continue;
          }
        }
        walk(child, inLink || child.tagName === "a");
      }
    };
    walk(tree, false);
  };
}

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
function rehypeCodeBlockLabels() {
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

function findCodeElement(node: Element | undefined): Element | undefined {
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

function classNamesOf(node: Element | undefined): string[] {
  const value: unknown = node?.properties.className;
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
}

function CodeBlock({ node, children }: { node?: Element; children?: ReactNode }) {
  const codeElement = findCodeElement(node);
  const langClass = classNamesOf(codeElement).find((name) => name.startsWith("language-"));
  const lang = langClass ? langClass.slice("language-".length) : "";
  const codeText = codeElement ? textOf(codeElement) : "";
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleCopy = async () => {
    if (!codeText) return;
    if (!(await copyText(codeText))) return;
    setCopied(true);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  const label = lang ? (LANGUAGE_LABELS[lang.toLowerCase()] ?? lang) : "";
  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-block-lang">{label}</span>
        <button
          type="button"
          className="code-block-copy"
          onClick={handleCopy}
          title={copied ? "已复制" : "复制代码"}
          aria-label={copied ? "已复制" : "复制代码"}
        >
          {copied ? <Check size={12} strokeWidth={2} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.75} aria-hidden="true" />}
        </button>
      </div>
      {children}
    </div>
  );
}

const REMARK_PLUGINS: Options["remarkPlugins"] = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: Options["rehypePlugins"] = [
  [rehypeKatex, { throwOnError: false }],
  [rehypeHighlight, { languages: HIGHLIGHT_LANGUAGES, detect: false }],
  rehypeFileLinks,
  rehypeCodeBlockLabels,
];

const COMPONENTS: Components = {
  a({ href, children, title }) {
    const fileContext = href ? parseFileReference(href) : null;
    if (fileContext) {
      const description = formatContextDescription(fileContext);
      return (
        <a
          className="markdown-link file-link"
          href={href}
          title={title ?? `${description}（点击打开）`}
          onClick={(event) => {
            event.preventDefault();
            vscode.postMessage({ type: "open_context", context: fileContext });
          }}
        >
          {children}
        </a>
      );
    }
    const safeHref = href && /^https?:\/\//i.test(href) ? href : undefined;
    return (
      <a
        className="markdown-link"
        href={safeHref}
        title={title ?? safeHref}
        onClick={(event) => {
          event.preventDefault();
          if (safeHref) {
            vscode.postMessage({ type: "open_url", url: safeHref });
          }
        }}
      >
        {children}
      </a>
    );
  },
  table({ children }) {
    return (
      <div className="markdown-table-wrap">
        <table>{children}</table>
      </div>
    );
  },
  div({ node, className, children }) {
    if (classNamesOf(node).includes("code-block")) {
      return <CodeBlock node={node}>{children}</CodeBlock>;
    }
    return <div className={className}>{children}</div>;
  },
};

export const MarkdownView = memo(function MarkdownView({ content }: { content: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
