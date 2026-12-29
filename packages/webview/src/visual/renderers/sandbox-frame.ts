function escapeInlineScript(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script");
}

/**
 * 生成 JS 沙箱页模板：内嵌引擎资源（可选）与通信 wrapper，
 * 由父级通过动态 import 加载模板并写入 iframe srcdoc（code-server 下无法直接导航到 vscode-resource 域名），
 * 配合 sandbox="allow-scripts"（不含 allow-same-origin）与断网 CSP 独立运行。
 */
export function buildSandboxFrameHtml(options: {
  engineSource?: string;
  wrapperSource: string;
}): string {
  const engineScript = options.engineSource
    ? `  <script nonce="__RUNFOLD_NONCE__">${escapeInlineScript(options.engineSource)}</script>\n`
    : "";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-__RUNFOLD_NONCE__'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';" />
  <title>Runfold Visual Sandbox</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
    .runfold-visual-root { position: relative; overflow: hidden; background: transparent; margin: 0; }
    .runfold-jxg-board { position: relative; overflow: hidden; background: transparent; margin: 0; }
    .runfold-jxg-board.jxgbox,
    .runfold-jxg-board .jxgbox { position: relative; overflow: hidden; background-color: transparent; margin: 0; }
    .runfold-jxg-board svg { display: block; }
    .runfold-visual-root canvas { display: block; }
  </style>
</head>
<body>
  <div id="board" class="runfold-visual-root"></div>
${engineScript}  <script nonce="__RUNFOLD_NONCE__">${escapeInlineScript(options.wrapperSource)}</script>
</body>
</html>
`;
}
