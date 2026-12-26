import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = path.join(root, "packages", "extension");
const { version } = JSON.parse(fs.readFileSync(path.join(extensionDir, "package.json"), "utf8"));
const vsix = path.join(root, "dist", `native-agent-poc-${version}.vsix`);
if (!fs.existsSync(vsix)) {
  console.error(`[install:ext] 未找到 ${vsix}，请先执行 pnpm run package`);
  process.exit(1);
}
const script = path.join(root, "scripts", "code-server.ps1");

const result = spawnSync(
  "pwsh",
  ["-NoProfile", "-File", script, "--install-extension", vsix, "--force"],
  { cwd: root, stdio: "inherit" },
);

process.exit(result.status ?? 1);
