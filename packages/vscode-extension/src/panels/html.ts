import * as crypto from "node:crypto";
import * as vscode from "vscode";
import {
  buildWebviewMountSpec,
  renderWebviewDocument,
  type WebviewMountView,
} from "@runfold/webview";

export interface RenderWebviewHtmlOptions {
  data?: Readonly<Record<string, string>>;
  importMap?: Readonly<Record<string, string>>;
}

/**
 * VS Code Webview 宿主适配：按 webview 包声明的视图挂载规格生成 HTML，
 * 这里只负责把 dist 相对路径转换为 asWebviewUri、生成 CSP nonce 并透传宿主 cspSource。
 */
export function renderWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  view: WebviewMountView,
  options?: RenderWebviewHtmlOptions,
): string {
  const distRoot = vscode.Uri.joinPath(extensionUri, "dist");
  const spec = buildWebviewMountSpec(view, {
    cspSource: webview.cspSource,
    ...(options?.data ? { data: options.data } : {}),
    ...(options?.importMap !== undefined ? { importMap: options.importMap } : {}),
  });
  return renderWebviewDocument(spec, {
    nonce: crypto.randomBytes(16).toString("hex"),
    cspSource: webview.cspSource,
    assetUrl: (file) =>
      webview
        .asWebviewUri(vscode.Uri.joinPath(distRoot, ...file.split("/")))
        .toString(),
  });
}
