import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { SessionRuntime } from "./session-manager";
import type { WebviewViewHost } from "./webview-view-host";

/** 导出 HTML 时使用的主题变量，补全 Webview 中由 VS Code 注入的 --vscode-* 变量 */
const EXPORT_THEME_CSS = `
:root {
  color-scheme: light dark;
  --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --vscode-font-size: 13px;
  --vscode-editor-font-family: Consolas, "Courier New", monospace;
  --vscode-foreground: #1f1f1f;
  --vscode-editor-background: #ffffff;
  --vscode-sideBar-background: #ffffff;
  --vscode-editorWidget-background: #f8f8f8;
  --vscode-input-background: rgba(128, 128, 128, 0.12);
  --vscode-input-foreground: #1f1f1f;
  --vscode-input-border: rgba(128, 128, 128, 0.35);
  --vscode-widget-border: rgba(128, 128, 128, 0.3);
  --vscode-textLink-foreground: #0066bf;
  --vscode-textCodeBlock-background: rgba(128, 128, 128, 0.12);
  --vscode-textBlockQuote-background: rgba(128, 128, 128, 0.1);
  --vscode-button-background: #0e639c;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #1177bb;
  --vscode-button-secondaryBackground: rgba(128, 128, 128, 0.25);
  --vscode-button-secondaryForeground: #1f1f1f;
  --vscode-button-secondaryHoverBackground: rgba(128, 128, 128, 0.35);
  --vscode-errorForeground: #c72e2e;
  --vscode-testing-iconPassed: #1f8a3b;
  --vscode-focusBorder: #007fd4;
  --vscode-inputValidation-errorBorder: rgba(199, 46, 46, 0.5);
  --vscode-inputValidation-errorBackground: rgba(199, 46, 46, 0.08);
  --vscode-inputValidation-warningBorder: #b89500;
  --vscode-inputValidation-warningBackground: rgba(204, 167, 0, 0.12);
  --vscode-toolbar-hoverBackground: rgba(128, 128, 128, 0.18);
  --vscode-scrollbarSlider-background: rgba(128, 128, 128, 0.35);
  --vscode-scrollbarSlider-hoverBackground: rgba(128, 128, 128, 0.55);
}
@media (prefers-color-scheme: dark) {
  :root {
    --vscode-foreground: #d4d4d4;
    --vscode-editor-background: #1e1e1e;
    --vscode-sideBar-background: #181818;
    --vscode-editorWidget-background: #252526;
    --vscode-input-background: rgba(128, 128, 128, 0.18);
    --vscode-input-foreground: #d4d4d4;
    --vscode-textLink-foreground: #3794ff;
    --vscode-textCodeBlock-background: rgba(128, 128, 128, 0.16);
    --vscode-textBlockQuote-background: rgba(128, 128, 128, 0.12);
    --vscode-button-secondaryForeground: #d4d4d4;
    --vscode-errorForeground: #f48771;
    --vscode-testing-iconPassed: #73c991;
    --vscode-inputValidation-errorBorder: rgba(244, 135, 113, 0.5);
    --vscode-inputValidation-errorBackground: rgba(244, 135, 113, 0.1);
    --vscode-inputValidation-warningBorder: #cca700;
    --vscode-inputValidation-warningBackground: rgba(204, 167, 0, 0.1);
  }
}
`;

/** 导出页面的布局覆盖样式：取消 Webview 的固定高度与内部滚动 */
const EXPORT_PAGE_CSS = `
html, body {
  height: auto;
  min-height: 100%;
  overflow: auto;
}
body {
  margin: 0;
  padding: 0;
  background: var(--vscode-editor-background);
  color: var(--vscode-foreground);
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
}
.export-page {
  max-width: 980px;
  margin: 0 auto;
  padding: 28px 20px 40px;
}
.export-page .messages {
  height: auto;
  min-height: 0;
  overflow: visible;
  padding: 0;
  gap: 12px;
}
.export-page .reasoning-content,
.export-page .fold-block pre,
.export-page .system-prompt-block pre {
  max-height: none;
  overflow: visible;
}
`;

/** 将 KaTeX CSS 中的 woff2 字体内联为 base64，保证导出文件可离线独立打开 */
async function inlineKatexFonts(css: string, fontsDir: string): Promise<string> {
  const cleaned = css.replace(
    /,url\(fonts\/[^)]+\.woff\) format\("woff"\),url\(fonts\/[^)]+\.ttf\) format\("truetype"\)/g,
    "",
  );
  const cache = new Map<string, string>();
  const pattern = /url\((fonts\/[^)]+\.woff2)\)/g;
  for (const match of cleaned.matchAll(pattern)) {
    const relative = match[1]!;
    if (cache.has(relative)) {
      continue;
    }
    try {
      const data = await fs.readFile(path.join(fontsDir, path.basename(relative)));
      cache.set(relative, `data:font/woff2;base64,${data.toString("base64")}`);
    } catch {
      // 字体缺失时保留原相对路径
    }
  }
  return cleaned.replace(pattern, (full, relative: string) => cache.get(relative) ?? full);
}

export interface HtmlExporterOptions {
  extensionUri: vscode.Uri;
  output: vscode.OutputChannel;
  viewHost: WebviewViewHost;
}

/** 导出对话为可离线打开的独立 HTML 文件 */
export class HtmlExporter {
  constructor(private readonly options: HtmlExporterOptions) {}

  async export(runtime: SessionRuntime, bodyHtml: string): Promise<void> {
    const { viewHost } = this.options;
    if (!bodyHtml.trim()) {
      viewHost.postToRuntime(runtime, {
        type: "notice",
        level: "error",
        message: "当前没有可导出的对话内容",
      });
      return;
    }
    try {
      const now = new Date();
      const pad = (value: number, length = 2): string => String(value).padStart(length, "0");
      const stamp =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const fileName = `native-agent-chat-${stamp}.html`;
      const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
      const defaultUri = workspaceUri
        ? vscode.Uri.joinPath(workspaceUri, fileName)
        : vscode.Uri.file(path.join(os.homedir(), fileName));
      const target = await vscode.window.showSaveDialog({
        title: "导出对话为 HTML",
        saveLabel: "导出",
        filters: { "HTML 文件": ["html"] },
        defaultUri,
      });
      if (!target) {
        return;
      }

      const distDir = path.join(this.options.extensionUri.fsPath, "dist");
      const [webviewCss, katexCssRaw] = await Promise.all([
        fs.readFile(path.join(distDir, "webview.css"), "utf8"),
        fs.readFile(path.join(distDir, "katex.min.css"), "utf8"),
      ]);
      const katexCss = await inlineKatexFonts(katexCssRaw, path.join(distDir, "fonts"));
      const titleTimestamp =
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Native Agent 对话记录 · ${titleTimestamp}</title>
  <style>${EXPORT_THEME_CSS}</style>
  <style>${katexCss}</style>
  <style>${webviewCss}</style>
  <style>${EXPORT_PAGE_CSS}</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
      await vscode.workspace.fs.writeFile(target, Buffer.from(html, "utf8"));
      viewHost.postToRuntime(runtime, {
        type: "notice",
        level: "info",
        message: `对话已导出：${target.fsPath}`,
      });
    } catch (error) {
      viewHost.postToRuntime(runtime, {
        type: "notice",
        level: "error",
        message: `导出失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}
