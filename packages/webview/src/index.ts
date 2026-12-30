/**
 * @runfold/webview 纯 Node 安全的根入口：供宿主壳（扩展宿主或 Web 宿主）在服务端/宿主进程读取
 * 视图清单、装载资源规格与 HTML 文档描述。严禁从本入口导出依赖 DOM 或 window 的 React 组件。
 */
export {
  OFFICE_IMPORTMAP_FILE,
  WEBVIEW_BUNDLES,
  buildWebviewMountSpec,
  isWebviewMountView,
  type BuildMountSpecOptions,
  type WebviewMountSpec,
  type WebviewMountView,
  type WebviewScriptSpec,
} from "./host/manifest.ts";
export {
  renderWebviewDocument,
  type RenderWebviewDocumentOptions,
} from "./host/html.ts";
