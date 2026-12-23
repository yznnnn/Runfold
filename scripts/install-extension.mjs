import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vsix = path.join(root, "dist", "native-agent-poc.vsix");
const script = path.join(root, "scripts", "code-server.ps1");

const result = spawnSync(
  "pwsh",
  ["-NoProfile", "-File", script, "--install-extension", vsix, "--force"],
  { cwd: root, stdio: "inherit" },
);

process.exit(result.status ?? 1);
