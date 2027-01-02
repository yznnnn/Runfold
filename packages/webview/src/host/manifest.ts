export type WebviewMountView = "session" | "history" | "settings" | "browser" | "computer" | "office";

export interface WebviewScriptSpec {
  readonly file: string;
  readonly type?: "module";
}

/** 各视图打包产物文件名：构建脚本与宿主 HTML 装载共用同一事实来源 */
export const WEBVIEW_BUNDLES = {
  main: "webview.js",
  browser: "browser.js",
  computer: "computer.js",
  office: "office/main.js",
} as const;

export const OFFICE_IMPORTMAP_FILE = "office/importmap.json";

/** 生成后交给宿主渲染器使用的纯数据挂载规格（纯数据描述，不引用 DOM 或宿主全局函数） */
export interface WebviewMountSpec {
  readonly view: string;
  readonly title: string;
  readonly styles: readonly string[];
  readonly scripts: readonly WebviewScriptSpec[];
  readonly csp: Readonly<Record<string, readonly string[]>>;
  readonly data: Readonly<Record<string, string>>;
  readonly importMap?: Readonly<Record<string, string>>;
}

interface ViewDefinition {
  readonly title: string;
  readonly styles: readonly string[];
  readonly scripts: readonly WebviewScriptSpec[];
  readonly csp?: (cspSource: string) => Record<string, readonly string[]>;
  readonly importMapFile?: string;
}

function mainViewDefinition(): ViewDefinition {
  return {
    title: "Runfold",
    styles: ["katex.min.css", "fonts/lxgw/reading-fonts.css", "webview.css"],
    scripts: [{ file: WEBVIEW_BUNDLES.main }],
    csp: (cspSource) => ({
      "font-src": [cspSource],
      "script-src": ["'wasm-unsafe-eval'", cspSource],
      "frame-src": [cspSource],
    }),
  };
}

const VIEW_DEFINITIONS: Record<WebviewMountView, ViewDefinition> = {
  session: mainViewDefinition(),
  history: mainViewDefinition(),
  settings: mainViewDefinition(),
  browser: {
    title: "浏览器",
    styles: ["browser.css"],
    scripts: [{ file: WEBVIEW_BUNDLES.browser }],
  },
  computer: {
    title: "电脑桌面",
    styles: ["computer.css"],
    scripts: [{ file: WEBVIEW_BUNDLES.computer }],
  },
  office: {
    title: "Office",
    styles: ["office/vendor/docx-react-styles.css", "office/main.css"],
    scripts: [{ file: WEBVIEW_BUNDLES.office, type: "module" }],
    csp: (cspSource) => ({
      "img-src": ["blob:"],
      "font-src": [cspSource, "data:", "blob:"],
      "script-src": ["'wasm-unsafe-eval'", cspSource, "blob:"],
      "worker-src": [cspSource, "blob:"],
      "connect-src": [cspSource, "data:", "blob:"],
    }),
    importMapFile: OFFICE_IMPORTMAP_FILE,
  },
};

export interface BuildMountSpecOptions {
  /** 宿主提供的 CSP 源标识（如 VS Code 的 webview.cspSource 或 Web 宿主的 origin） */
  cspSource: string;
  data?: Readonly<Record<string, string>>;
  importMap?: Readonly<Record<string, string>>;
}

/** 按视图标识生成挂载规格：脚本、样式、CSP 与 importmap 需求全部由 webview 自身声明 */
export function buildWebviewMountSpec(
  view: WebviewMountView,
  options: BuildMountSpecOptions,
): WebviewMountSpec {
  const def = VIEW_DEFINITIONS[view];
  return {
    view,
    title: def.title,
    styles: def.styles,
    scripts: def.scripts,
    csp: def.csp ? def.csp(options.cspSource) : {},
    data: { ...(options.data ?? {}) },
    ...(options.importMap !== undefined || def.importMapFile
      ? { importMap: options.importMap ?? {} }
      : {}),
  };
}

export function isWebviewMountView(value: unknown): value is WebviewMountView {
  return typeof value === "string" && value in VIEW_DEFINITIONS;
}
