import type { Element, Root } from "hast";
import type { ChatContextItem } from "@runfold/agent-core";
import { createElement, textOf } from "./hast.ts";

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
export function parseFileReference(raw: string): ChatContextItem | null {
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

/**
 * 行内代码自动链接只接受显式路径（含目录分隔符，如 `src/app.ts` 或 `./package.json`）；
 * 裸文件名缺少定位信息，按普通文本处理，避免被误解析到工作区根目录。
 */
export function parseInlineFileReference(raw: string): ChatContextItem | null {
  if (typeof raw !== "string") return null;
  const pathPart = raw
    .trim()
    .replace(/#L?\d+(?:-L?\d+)?$/i, "")
    .replace(/:\d+(?:-\d+)?$/, "");
  if (!pathPart.includes("/") && !pathPart.includes("\\")) {
    return null;
  }
  return parseFileReference(raw);
}

export function fileReferenceHref(item: ChatContextItem): string {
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
export function rehypeFileLinks() {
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
          const item = parseInlineFileReference(textOf(child));
          if (item) {
            node.children[i] = createElement(
              "a",
              { href: fileReferenceHref(item), className: ["inline-code-link"] },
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
