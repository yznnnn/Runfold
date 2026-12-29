import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = path.join(root, "packages", "vscode-extension");
const pkgFile = path.join(extensionDir, "package.json");
const changelogFile = path.join(extensionDir, "CHANGELOG.md");

const LEVELS = ["patch", "minor", "major"];
const SEMVER = /^\d+\.\d+\.\d+$/;

function parseNext(current, arg) {
  if (SEMVER.test(arg)) {
    return arg;
  }
  if (!LEVELS.includes(arg)) {
    throw new Error(`用法：node scripts/bump-version.mjs <patch|minor|major|x.y.z>，收到：${arg}`);
  }
  const [major, minor, patch] = current.split(".").map(Number);
  if (arg === "major") return `${major + 1}.0.0`;
  if (arg === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function today() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const arg = process.argv[2];
if (!arg) {
  console.error("用法：node scripts/bump-version.mjs <patch|minor|major|x.y.z>");
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
const previous = pkg.version;
const next = parseNext(previous, arg);
if (next === previous) {
  console.error(`[version] 目标版本 ${next} 与当前版本相同，无需修改`);
  process.exit(1);
}

pkg.version = next;
fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);

let changelogUpdated = false;
if (fs.existsSync(changelogFile)) {
  const text = fs.readFileSync(changelogFile, "utf8");
  const unreleased = /^## \[Unreleased\][ \t]*$/m;
  if (unreleased.test(text)) {
    const date = today();
    fs.writeFileSync(
      changelogFile,
      text.replace(unreleased, `## [Unreleased]\n\n## [${next}] - ${date}`),
    );
    changelogUpdated = true;
  }
}

console.log(`[version] packages/vscode-extension/package.json: ${previous} → ${next}`);
if (changelogUpdated) {
  console.log(`[version] CHANGELOG.md 已生成 [${next}] 条目`);
} else {
  console.log(`[version] 未找到 ## [Unreleased] 条目，请手动更新 CHANGELOG.md`);
}
