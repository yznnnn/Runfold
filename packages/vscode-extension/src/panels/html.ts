import * as crypto from "node:crypto";
import * as vscode from "vscode";

export interface WebviewScriptResource {
  /** 相对 dist 目录的脚本路径 */
  file: string;
  type?: "module";
}

export interface WebviewHtmlOptions {
  webview: vscode.Webview;
  extensionUri: vscode.Uri;
  /** Webview 根节点的 data-view 标识 */
  view: string;
  title: string;
  /** 相对 dist 目录的脚本，按顺序加载 */
  scripts: readonly WebviewScriptResource[];
  /** 相对 dist 目录的样式，按顺序加载 */
  styles?: readonly string[];
  /** 追加到基础 CSP 指令的来源；script-src 会自动带上本次生成的 nonce */
  csp?: Readonly<Record<string, readonly string[]>>;
  /** 根节点附加的 data-* 属性（无需 data- 前缀），值自动转义 */
  data?: Readonly<Record<string, string>>;
  /** ESM importmap：模块说明符 -> 相对 dist 的路径（可带 dist/ 前缀） */
  importMap?: Readonly<Record<string, string>>;
}

const CSP_DIRECTIVE_ORDER = [
  "default-src",
  "img-src",
  "style-src",
  "font-src",
  "script-src",
  "worker-src",
  "connect-src",
] as const;

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function normalizeDistPath(file: string): string {
  return file.startsWith("dist/") ? file.slice("dist/".length) : file.replace(/^\/+/, "");
}

/**
 * 生成 Runfold Webview 的统一 HTML 外壳：
 * 绑定 dist 资源路径、CSP、nonce、importmap 与根节点 data-* 属性，并统一做转义。
 */
export function renderWebviewHtml(options: WebviewHtmlOptions): string {
  const { webview, extensionUri } = options;
  const nonce = crypto.randomBytes(16).toString("hex");
  const distRoot = vscode.Uri.joinPath(extensionUri, "dist");
  const asset = (file: string): string =>
    webview
      .asWebviewUri(vscode.Uri.joinPath(distRoot, ...normalizeDistPath(file).split("/")))
      .toString();

  const directives = new Map<string, string[]>();
  directives.set("default-src", ["'none'"]);
  directives.set("img-src", [webview.cspSource, "data:"]);
  directives.set("style-src", [webview.cspSource, "'unsafe-inline'"]);
  directives.set("script-src", [`'nonce-${nonce}'`]);
  for (const [directive, sources] of Object.entries(options.csp ?? {})) {
    const existing = directives.get(directive) ?? [];
    directives.set(directive, [...existing, ...sources]);
  }
  const orderedKeys = [
    ...CSP_DIRECTIVE_ORDER.filter((directive) => directives.has(directive)),
    ...[...directives.keys()].filter(
      (directive) => !(CSP_DIRECTIVE_ORDER as readonly string[]).includes(directive),
    ),
  ];
  const csp = orderedKeys
    .map((directive) => `${directive} ${directives.get(directive)!.join(" ")}`)
    .join("; ");

  const dataAttributes = Object.entries(options.data ?? {})
    .map(([key, value]) => ` data-${key}="${escapeAttribute(value)}"`)
    .join("");
  const visualBase = escapeAttribute(asset("visual"));

  const styleTags = (options.styles ?? [])
    .map((file) => `  <link rel="stylesheet" href="${escapeAttribute(asset(file))}" />`)
    .join("\n");

  const importMapTag = options.importMap
    ? (() => {
        const imports: Record<string, string> = {};
        for (const [specifier, file] of Object.entries(options.importMap)) {
          imports[specifier] = asset(file);
        }
        const json = JSON.stringify({ imports }).replace(/</g, "\\u003c");
        return `  <script type="importmap" nonce="${nonce}">${json}</script>\n`;
      })()
    : "";

  const scriptTags = options.scripts
    .map((script) => {
      const typeAttr = script.type === "module" ? ' type="module"' : "";
      return `  <script${typeAttr} nonce="${nonce}" src="${escapeAttribute(asset(script.file))}"></script>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
${styleTags}
  <title>${escapeText(options.title)}</title>
</head>
<body>
  <div id="root" data-view="${escapeAttribute(options.view)}" data-visual-base="${visualBase}"${dataAttributes}></div>
${importMapTag}${scriptTags}
</body>
</html>`;
}
