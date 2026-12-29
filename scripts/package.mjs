import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = path.join(root, "packages", "vscode-extension");
const outDir = path.join(root, "release");
const { version } = JSON.parse(fs.readFileSync(path.join(extensionDir, "package.json"), "utf8"));
const outFile = path.join(outDir, `runfold-${version}.vsix`);
const vsce = path.join(
  root,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "vsce.cmd" : "vsce",
);

fs.mkdirSync(outDir, { recursive: true });

const prepareResult = spawnSync(
  process.execPath,
  [path.join(root, "scripts", "prepare-cua-driver.mjs")],
  { cwd: root, stdio: "inherit" },
);
if (prepareResult.status !== 0) {
  process.exit(prepareResult.status ?? 1);
}

const result = spawnSync(
  vsce,
  ["package", "--no-dependencies", "--allow-missing-repository", "-o", outFile],
  { cwd: extensionDir, stdio: "inherit", shell: process.platform === "win32" },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
console.log(`[package] ${outFile}`);
