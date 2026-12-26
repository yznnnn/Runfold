import * as esbuild from "esbuild";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "packages", "extension", "dist");
const watch = process.argv.includes("--watch");
const webviewRequire = createRequire(path.join(root, "packages", "webview", "package.json"));
const extensionRequire = createRequire(path.join(root, "packages", "extension", "package.json"));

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

function copyKatexAssets() {
  const katexDist = path.join(resolvePackageDir(webviewRequire, "katex"), "dist");
  fs.copyFileSync(path.join(katexDist, "katex.min.css"), path.join(distDir, "katex.min.css"));
  fs.cpSync(path.join(katexDist, "fonts"), path.join(distDir, "fonts"), { recursive: true });
}
copyKatexAssets();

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

/** @type {import("esbuild").BuildOptions} */
const extensionOptions = {
  entryPoints: [path.join(root, "packages/extension/src/extension.ts")],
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
const serverOptions = {
  entryPoints: [path.join(root, "packages/extension/src/mcp/servers/websearch.ts")],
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
  entryPoints: [path.join(root, "packages/extension/src/speech/worker.ts")],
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
  outfile: path.join(distDir, "webview.js"),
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
  outfile: path.join(distDir, "browser.js"),
  sourcemap: false,
  minify: false,
  logLevel: "info",
};

if (watch) {
  const contexts = await Promise.all([
    esbuild.context(extensionOptions),
    esbuild.context(serverOptions),
    esbuild.context(speechWorkerOptions),
    esbuild.context(webviewOptions),
    esbuild.context(browserViewOptions),
  ]);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log("[build] watching...");
} else {
  await Promise.all([
    esbuild.build(extensionOptions),
    esbuild.build(serverOptions),
    esbuild.build(speechWorkerOptions),
    esbuild.build(webviewOptions),
    esbuild.build(browserViewOptions),
  ]);
  console.log("[build] done");
}
