import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "packages", "extension", "dist");
const watch = process.argv.includes("--watch");

if (!watch) {
  fs.rmSync(distDir, { recursive: true, force: true });
}
fs.mkdirSync(distDir, { recursive: true });

function copyKatexAssets() {
  const katexDist = path.join(root, "node_modules", "katex", "dist");
  fs.copyFileSync(path.join(katexDist, "katex.min.css"), path.join(distDir, "katex.min.css"));
  fs.cpSync(path.join(katexDist, "fonts"), path.join(distDir, "fonts"), { recursive: true });
}
copyKatexAssets();

/** @type {import("esbuild").BuildOptions} */
const extensionOptions = {
  entryPoints: [path.join(root, "packages/extension/src/extension.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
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

if (watch) {
  const contexts = await Promise.all([
    esbuild.context(extensionOptions),
    esbuild.context(serverOptions),
    esbuild.context(webviewOptions),
  ]);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log("[build] watching...");
} else {
  await Promise.all([
    esbuild.build(extensionOptions),
    esbuild.build(serverOptions),
    esbuild.build(webviewOptions),
  ]);
  console.log("[build] done");
}
