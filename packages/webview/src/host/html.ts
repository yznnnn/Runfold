import type { WebviewMountSpec } from "./manifest.ts";

export interface RenderWebviewDocumentOptions {
  nonce: string;
  cspSource: string;
  /** 宿主把 dist 相对路径映射为当前环境可访问的 URL（VS Code 下为 asWebviewUri，Web 宿主下为 HTTP 路径） */
  assetUrl(file: string): string;
  /** 是否注入宿主桥接脚本（默认 true）：把宿主提供的通道挂到 window.__runfoldChannel */
  injectChannelBridge?: boolean;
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

function normalizeAssetPath(file: string): string {
  return file.startsWith("dist/") ? file.slice("dist/".length) : file.replace(/^\/+/, "");
}

/**
 * 纯函数渲染 Webview 完整 HTML 文档：宿主只负责提供 nonce、CSP source 与资源 URL 映射，
 * 具体加载哪个脚本、样式、importmap 和根节点属性由 webview 的挂载规格决定。
 */
export function renderWebviewDocument(
  spec: WebviewMountSpec,
  options: RenderWebviewDocumentOptions,
): string {
  const { nonce, cspSource } = options;
  const asset = (file: string): string => options.assetUrl(normalizeAssetPath(file));

  const directives = new Map<string, string[]>();
  directives.set("default-src", ["'none'"]);
  directives.set("img-src", [cspSource, "data:"]);
  directives.set("style-src", [cspSource, "'unsafe-inline'"]);
  directives.set("script-src", [`'nonce-${nonce}'`]);
  for (const [directive, sources] of Object.entries(spec.csp)) {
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

  const dataAttributes = Object.entries(spec.data)
    .map(([key, value]) => ` data-${key}="${escapeAttribute(value)}"`)
    .join("");
  const visualBase = escapeAttribute(asset("visual"));

  const styleTags = spec.styles
    .map((file) => `  <link rel="stylesheet" href="${escapeAttribute(asset(file))}" />`)
    .join("\n");

  const importMapTag = spec.importMap
    ? (() => {
        const imports: Record<string, string> = {};
        for (const [specifier, file] of Object.entries(spec.importMap)) {
          imports[specifier] = asset(file);
        }
        const json = JSON.stringify({ imports }).replace(/</g, "\\u003c");
        return `  <script type="importmap" nonce="${nonce}">${json}</script>\n`;
      })()
    : "";

  const bridgeScript =
    options.injectChannelBridge === false
      ? ""
      : `  <script nonce="${nonce}">window.__runfoldChannel = acquireVsCodeApi();</script>\n`;

  const scriptTags = spec.scripts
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
  <title>${escapeText(spec.title)}</title>
</head>
<body>
  <div id="root" data-view="${escapeAttribute(spec.view)}" data-visual-base="${visualBase}"${dataAttributes}></div>
${bridgeScript}${importMapTag}${scriptTags}
</body>
</html>`;
}
