import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const extensionDir = path.join(root, "packages", "vscode-extension");
const { version } = JSON.parse(fs.readFileSync(path.join(extensionDir, "package.json"), "utf8"));
const vsix = path.join(root, "release", `runfold-${version}.vsix`);
if (!fs.existsSync(vsix)) {
  console.error(`[install:ext] 未找到 ${vsix}，请先执行 pnpm run package`);
  process.exit(1);
}
const script = path.join(root, "dev", "windows", "code-server.mjs");

const result = spawnSync(
  process.execPath,
  [script, "--install-extension", vsix, "--force"],
  { cwd: root, stdio: "inherit" },
);

process.exit(result.status ?? 1);
