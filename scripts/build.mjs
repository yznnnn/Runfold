import * as esbuild from "esbuild";
import fs from "node:fs";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSandboxFrameHtml } from "../packages/webview/src/visual/renderers/sandbox-frame.ts";
import { WEBVIEW_BUNDLES } from "../packages/webview/src/host/manifest.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "packages", "vscode-extension", "dist");
const watch = process.argv.includes("--watch");
const webviewRequire = createRequire(path.join(root, "packages", "webview", "package.json"));
const extensionRequire = createRequire(path.join(root, "packages", "vscode-extension", "package.json"));

/** 按使用方包的解析结果定位依赖真实目录（兼容 pnpm 符号链接布局） */
function resolvePackageDir(localRequire, name) {
  let dir = path.dirname(localRequire.resolve(name));
  while (!fs.existsSync(path.join(dir, "package.json"))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`无法定位依赖包目录：${name}`);
    }
    dir = parent;
  }
  return dir;
}

if (!watch) {
  fs.rmSync(distDir, { recursive: true, force: true });
}
fs.mkdirSync(distDir, { recursive: true });

/** 服务器模式 /admin 静态管理页：原样复制到 dist/admin，不依赖外网 */
function copyAdminAssets() {
  fs.cpSync(path.join(root, "packages/storage/src/server/admin"), path.join(distDir, "admin"), {
    recursive: true,
  });
}
copyAdminAssets();

function copyKatexAssets() {
  const katexDist = path.join(resolvePackageDir(webviewRequire, "katex"), "dist");
  fs.copyFileSync(path.join(katexDist, "katex.min.css"), path.join(distDir, "katex.min.css"));
  fs.cpSync(path.join(katexDist, "fonts"), path.join(distDir, "fonts"), { recursive: true });
}
copyKatexAssets();

/** 自包含 LXGW 阅读字体：复制前按来源清单校验 SHA-256，确保官方原文件未被改写，并连同完整 OFL.txt 入包 */
function copyLxgwReadingFonts() {
  const sourceDir = path.join(root, "packages", "webview", "assets", "fonts", "lxgw");
  const provenance = JSON.parse(
    fs.readFileSync(path.join(sourceDir, "PROVENANCE.json"), "utf8"),
  );
  for (const item of provenance.files) {
    const bytes = fs.readFileSync(path.join(sourceDir, item.file));
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== item.bytes || digest !== item.sha256) {
      throw new Error(`[fonts] LXGW 字体文件与官方未修改原文件不一致：${item.file}`);
    }
  }
  fs.cpSync(sourceDir, path.join(distDir, "fonts", "lxgw"), { recursive: true });
}
copyLxgwReadingFonts();

/**
 * playwright-core 在运行时会通过 __dirname 定位自身的 package.json / browsers.json，
 * 直接打进 bundle 会破坏 packageRoot 解析，因此作为外部依赖随扩展 dist/node_modules 一起发布。
 */
function copyPlaywrightCore() {
  const source = resolvePackageDir(extensionRequire, "playwright-core");
  const target = path.join(distDir, "node_modules", "playwright-core");
  fs.cpSync(source, target, { recursive: true });
}
copyPlaywrightCore();

/**
 * sherpa-onnx 的 WASM 包（sherpa-onnx-wasm-nodejs.js + .wasm + 胶水脚本）通过相对路径加载，
 * 与 playwright-core 一样作为外部依赖复制到 dist/node_modules；
 * 单个包同时支持 Windows / Linux / macOS，无需按平台打包原生二进制。
 */
function copySherpaOnnx() {
  const source = resolvePackageDir(extensionRequire, "sherpa-onnx");
  const target = path.join(distDir, "node_modules", "sherpa-onnx");
  fs.cpSync(source, target, { recursive: true });
}
copySherpaOnnx();

/**
 * BetterOffice 的浏览器编辑器以原生 ESM 运行，内部通过 new Worker(new URL("./xxxWorker.mjs", import.meta.url))
 * 与 WASM 相对路径加载资源，因此不能打进单文件：原样复制到 dist/node_modules/@betteroffice，
 * 由 webview 的 importmap 映射到这些文件，同时供扩展宿主的 headless peer 动态 import。
 */
const docxReactDir = resolvePackageDir(webviewRequire, "@betteroffice/docx-react");
const xlsxReactDir = resolvePackageDir(webviewRequire, "@betteroffice/xlsx-react");
const pptxReactDir = resolvePackageDir(webviewRequire, "@betteroffice/pptx-react");
const fontsDir = resolvePackageDir(webviewRequire, "@betteroffice/fonts");
const fontsCjkDir = resolvePackageDir(webviewRequire, "@betteroffice/fonts-cjk");
const docxReactRequire = createRequire(path.join(docxReactDir, "package.json"));
const xlsxReactRequire = createRequire(path.join(xlsxReactDir, "package.json"));
const pptxReactRequire = createRequire(path.join(pptxReactDir, "package.json"));
const fontsRequire = createRequire(path.join(fontsDir, "package.json"));
const betterOfficeDirs = new Map([
  ["@betteroffice/docx-react", docxReactDir],
  ["@betteroffice/xlsx-react", xlsxReactDir],
  ["@betteroffice/pptx-react", pptxReactDir],
  ["@betteroffice/docx", resolvePackageDir(docxReactRequire, "@betteroffice/docx")],
  ["@betteroffice/xlsx", resolvePackageDir(xlsxReactRequire, "@betteroffice/xlsx")],
  ["@betteroffice/pptx", resolvePackageDir(pptxReactRequire, "@betteroffice/pptx")],
  ["@betteroffice/docx-i18n", resolvePackageDir(docxReactRequire, "@betteroffice/docx-i18n")],
  ["@betteroffice/xlsx-i18n", resolvePackageDir(xlsxReactRequire, "@betteroffice/xlsx-i18n")],
  ["@betteroffice/pptx-i18n", resolvePackageDir(pptxReactRequire, "@betteroffice/pptx-i18n")],
  ["@betteroffice/fonts", fontsDir],
  ["@betteroffice/fonts-latin", resolvePackageDir(fontsRequire, "@betteroffice/fonts-latin")],
  ["@betteroffice/fonts-cjk", fontsCjkDir],
]);

function copyBetterOfficePackages() {
  for (const [name, source] of betterOfficeDirs) {
    const target = path.join(distDir, "node_modules", ...name.split("/"));
    fs.cpSync(source, target, { recursive: true });
  }
}
copyBetterOfficePackages();

/** 根据各包 package.json 的 exports 生成浏览器 importmap（路径相对扩展根目录） */
function buildOfficeImportMap() {
  const map = {};
  for (const [name, dir] of betterOfficeDirs) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const exportsField = pkg.exports ?? {};
    for (const [key, value] of Object.entries(exportsField)) {
      if (key === "./package.json") continue;
      const target =
        typeof value === "string"
          ? value
          : (value?.import ?? value?.default ?? value?.module ?? value?.types);
      if (typeof target !== "string" || !/\.(m?js)$/.test(target)) continue;
      const specifier = key === "." ? name : `${name}/${key.replace(/^\.\//, "")}`;
      map[specifier] = `dist/node_modules/${name}/${target.replace(/^\.\//, "")}`;
    }
  }
  Object.assign(map, {
    react: "dist/office/vendor/react-all.mjs",
    "react-dom": "dist/office/vendor/react-dom.mjs",
    "react-dom/client": "dist/office/vendor/react-dom-client.mjs",
    "react/jsx-runtime": "dist/office/vendor/react-jsx-runtime.mjs",
    "react/jsx-dev-runtime": "dist/office/vendor/react-jsx-runtime.mjs",
    "@radix-ui/react-select": "dist/office/vendor/radix-select.mjs",
    clsx: "dist/office/vendor/clsx.mjs",
    sonner: "dist/office/vendor/sonner.mjs",
  });
  return map;
}

const RESERVED_WORDS = new Set([
  "default", "class", "function", "var", "let", "const", "return", "if", "else", "for", "while",
  "do", "switch", "case", "break", "continue", "new", "delete", "typeof", "instanceof", "in",
  "of", "void", "this", "super", "extends", "import", "export", "yield", "await", "async",
  "static", "try", "catch", "finally", "throw", "debugger", "with", "enum", "null", "true", "false",
]);

/** 生成指定模块的具名导出语句（跳过保留字与重复名） */
function namedExportLines(moduleObject, localName, usedNames, aliasPrefix = "") {
  const lines = [];
  for (const key of Object.keys(moduleObject)) {
    if (!/^[A-Za-z_$][\w$]*$/.test(key) || RESERVED_WORDS.has(key) || usedNames.has(key)) {
      continue;
    }
    usedNames.add(key);
    lines.push(`export const ${key} = ${localName}[${JSON.stringify(key)}];`);
  }
  return lines;
}

/**
 * React 全家桶打进同一个 ESM（react-all.mjs），保证 React 单实例：
 * 其余 react-dom / react-dom/client / react/jsx-runtime 的 shim 都从 react-all.mjs 转出，
 * 避免 CJS 子路径被 external 后形成自引用循环或重复实例。
 */
function buildReactAllEntry() {
  const react = webviewRequire("react");
  const names = Object.keys(react).filter(
    (key) => /^[A-Za-z_$][\w$]*$/.test(key) && !RESERVED_WORDS.has(key),
  );
  const lines = [
    'import React from "react";',
    'import ReactDOM from "react-dom";',
    'import ReactDOMClient from "react-dom/client";',
    'import JsxRuntime from "react/jsx-runtime";',
    "export default React;",
  ];
  for (const name of names) {
    lines.push(`export const ${name} = React[${JSON.stringify(name)}];`);
  }
  lines.push("export const __ReactDOM = ReactDOM;");
  lines.push("export const __ReactDOMClient = ReactDOMClient;");
  lines.push("export const __JsxRuntime = JsxRuntime;");
  return lines.join("\n");
}

function writeReactShims() {
  const reactDom = webviewRequire("react-dom");
  const used = new Set(["default"]);
  const domLines = [
    'import { __ReactDOM } from "./react-all.mjs";',
    "export default __ReactDOM;",
    ...namedExportLines(reactDom, "__ReactDOM", used),
  ];
  fs.writeFileSync(path.join(officeVendorDir, "react-dom.mjs"), domLines.join("\n"));
  fs.writeFileSync(
    path.join(officeVendorDir, "react-dom-client.mjs"),
    [
      'import { __ReactDOMClient } from "./react-all.mjs";',
      "export const createRoot = __ReactDOMClient.createRoot;",
      "export const hydrateRoot = __ReactDOMClient.hydrateRoot;",
      "export default __ReactDOMClient;",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(officeVendorDir, "react-jsx-runtime.mjs"),
    [
      'import { __JsxRuntime } from "./react-all.mjs";',
      "export const Fragment = __JsxRuntime.Fragment;",
      "export const jsx = __JsxRuntime.jsx;",
      "export const jsxs = __JsxRuntime.jsxs;",
      "export default __JsxRuntime;",
    ].join("\n"),
  );
}

const OFFICE_ENTRY_DIR = path.join(root, "packages/webview/src/office");
const officeVendorDir = path.join(distDir, "office", "vendor");
fs.mkdirSync(officeVendorDir, { recursive: true });
fs.mkdirSync(path.join(OFFICE_ENTRY_DIR), { recursive: true });

const VENDOR_EXTERNALS = ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"];

/** BetterOffice React 包依赖的第三方库：打成单文件 ESM 并通过 importmap 提供 */
const thirdPartyVendorBuilds = [
  {
    outfile: "radix-select.mjs",
    contents: 'export * from "@radix-ui/react-select";',
    resolveDir: docxReactDir,
  },
  {
    outfile: "clsx.mjs",
    contents: 'export { default } from "clsx";\nexport * from "clsx";',
    resolveDir: docxReactDir,
  },
  {
    outfile: "sonner.mjs",
    contents: 'export * from "sonner";',
    resolveDir: docxReactDir,
  },
];

/** @type {import("esbuild").BuildOptions[]} */
const officeVendorBuilds = [
  {
    stdin: {
      contents: buildReactAllEntry(),
      resolveDir: path.join(root, "packages/webview"),
      loader: "js",
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    outfile: path.join(officeVendorDir, "react-all.mjs"),
    logLevel: "warning",
  },
  ...thirdPartyVendorBuilds.map((item) => ({
    stdin: { contents: item.contents, resolveDir: item.resolveDir, loader: "js" },
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    external: VENDOR_EXTERNALS,
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    outfile: path.join(officeVendorDir, item.outfile),
    logLevel: "warning",
  })),
];

function copyOfficeStyles() {
  const source = path.join(docxReactDir, "dist", "styles.css");
  fs.copyFileSync(source, path.join(officeVendorDir, "docx-react-styles.css"));
}

async function buildOfficeAssets() {
  fs.writeFileSync(
    path.join(distDir, "office", "importmap.json"),
    JSON.stringify(buildOfficeImportMap(), null, 2),
  );
  copyOfficeStyles();
  writeReactShims();
  await Promise.all(officeVendorBuilds.map((options) => esbuild.build(options)));
}
if (!watch) {
  await buildOfficeAssets();
} else {
  copyOfficeStyles();
  writeReactShims();
  fs.writeFileSync(
    path.join(distDir, "office", "importmap.json"),
    JSON.stringify(buildOfficeImportMap(), null, 2),
  );
  await Promise.all(officeVendorBuilds.map((options) => esbuild.build(options)));
}

const VISUAL_DIR = path.join(distDir, "visual");
fs.mkdirSync(VISUAL_DIR, { recursive: true });

const visualEntryDir = path.join(root, "packages/webview/src/visual");

/** 打通用的浏览器单文件 ESM 构建（Mermaid、Graphviz WASM） */
function visualEsmOptions(entry, outfile) {
  return {
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    splitting: false,
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    outfile: path.join(VISUAL_DIR, outfile),
    logLevel: "warning",
  };
}

/** 沙箱 wrapper 构建：打包为 IIFE 文本，供注入 srcdoc 模板 */
function visualWrapperOptions(entry) {
  return {
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    write: false,
    logLevel: "warning",
  };
}

const sandboxWrapperBuilds = [
  {
    template: "frame.mjs",
    entry: path.join(visualEntryDir, "renderers/sandbox-main.ts"),
  },
  {
    template: "cytoscape-frame.mjs",
    entry: path.join(visualEntryDir, "renderers/cytoscape-main.ts"),
  },
  {
    template: "echarts-frame.mjs",
    entry: path.join(visualEntryDir, "renderers/echarts-main.ts"),
  },
  {
    template: "three-frame.mjs",
    entry: path.join(visualEntryDir, "renderers/three-main.ts"),
  },
];

/** 构建图形渲染静态资源：Mermaid / DOT 模块与各 JS 引擎的断网沙箱模板 */
async function buildVisualAssets() {
  const jsxgraphDir = resolvePackageDir(webviewRequire, "jsxgraph");
  const jsxgraphSource = fs.readFileSync(
    path.join(jsxgraphDir, "distrib", "jsxgraphcore.js"),
    "utf8",
  );
  const wrapperResults = await Promise.all([
    ...sandboxWrapperBuilds.map(async (item) => ({
      ...item,
      result: await esbuild.build(visualWrapperOptions(item.entry)),
    })),
    esbuild.build(
      visualEsmOptions(path.join(visualEntryDir, "mermaid-entry.ts"), "mermaid.mjs"),
    ),
    esbuild.build(visualEsmOptions(path.join(visualEntryDir, "dot-entry.ts"), "dot.mjs")),
    esbuild.build(
      visualEsmOptions(path.join(visualEntryDir, "smiles-entry.ts"), "smiles.mjs"),
    ),
  ]);
  for (const item of wrapperResults.slice(0, sandboxWrapperBuilds.length)) {
    const wrapperSource = item.result.outputFiles?.[0]?.text;
    if (!wrapperSource) {
      throw new Error(`无法生成图形沙箱模板：${item.template}`);
    }
    const frameHtml = buildSandboxFrameHtml({
      ...(item.template === "frame.mjs" ? { engineSource: jsxgraphSource } : {}),
      wrapperSource,
    });
    fs.writeFileSync(
      path.join(VISUAL_DIR, item.template),
      `export const SANDBOX_FRAME_TEMPLATE = ${JSON.stringify(frameHtml)};\n`,
    );
  }
}
await buildVisualAssets();

/** @type {import("esbuild").BuildOptions} */
const extensionOptions = {
  entryPoints: [path.join(root, "packages/vscode-extension/src/extension.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode", "playwright-core"],
  outfile: path.join(distDir, "extension.js"),
  sourcemap: true,
  logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const officePeerOptions = {
  entryPoints: [path.join(root, "packages/vscode-extension/src/office/peer.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["@betteroffice/*"],
  outfile: path.join(distDir, "office-peer.mjs"),
  sourcemap: true,
  logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const serverOptions = {
  entryPoints: [path.join(root, "packages/runtime/src/mcp/servers/websearch.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: path.join(distDir, "servers", "websearch.js"),
  sourcemap: true,
  logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const speechWorkerOptions = {
  entryPoints: [path.join(root, "packages/runtime/src/speech/worker.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["sherpa-onnx"],
  outfile: path.join(distDir, "speech-worker.js"),
  sourcemap: true,
  logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const webviewOptions = {
  entryPoints: [path.join(root, "packages/webview/src/main.tsx")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  jsx: "automatic",
  outfile: path.join(distDir, WEBVIEW_BUNDLES.main),
  sourcemap: false,
  minify: false,
  logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const browserViewOptions = {
  entryPoints: [path.join(root, "packages/webview/src/browser/main.tsx")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  jsx: "automatic",
  outfile: path.join(distDir, WEBVIEW_BUNDLES.browser),
  sourcemap: false,
  minify: false,
  logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const computerViewOptions = {
  entryPoints: [path.join(root, "packages/webview/src/computer/main.tsx")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  jsx: "automatic",
  outfile: path.join(distDir, WEBVIEW_BUNDLES.computer),
  sourcemap: false,
  minify: false,
  logLevel: "info",
};

/** Office 面板入口：ESM 输出，React 与 BetterOffice 由 importmap 映射到 vendor 文件 */
/** @type {import("esbuild").BuildOptions} */
const officeViewOptions = {
  entryPoints: [path.join(OFFICE_ENTRY_DIR, "main.tsx")],
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  jsx: "automatic",
  external: [
    "react",
    "react-dom",
    "react-dom/client",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
    "@betteroffice/*",
  ],
  outfile: path.join(distDir, WEBVIEW_BUNDLES.office),
  sourcemap: false,
  minify: false,
  logLevel: "info",
};

if (watch) {
  const contexts = await Promise.all([
    esbuild.context(extensionOptions),
    esbuild.context(officePeerOptions),
    esbuild.context(serverOptions),
    esbuild.context(speechWorkerOptions),
    esbuild.context(webviewOptions),
    esbuild.context(browserViewOptions),
    esbuild.context(computerViewOptions),
    esbuild.context(officeViewOptions),
  ]);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log("[build] watching...");
} else {
  await Promise.all([
    esbuild.build(extensionOptions),
    esbuild.build(officePeerOptions),
    esbuild.build(serverOptions),
    esbuild.build(speechWorkerOptions),
    esbuild.build(webviewOptions),
    esbuild.build(browserViewOptions),
    esbuild.build(computerViewOptions),
    esbuild.build(officeViewOptions),
  ]);
  console.log("[build] done");
}
