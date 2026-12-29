import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(packageRoot, "src");

function walk(dir, exts = [".ts"]) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist"].includes(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(file, exts));
    else if (exts.some((ext) => file.endsWith(ext))) out.push(file);
  }
  return out;
}

test("@runfold/agent-runtime 源码不依赖 vscode、扩展宿主包或越出本包目录", () => {
  const files = walk(srcRoot);
  assert.ok(files.length > 50, "runtime 源文件应已迁入本包");

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(text, /(?:from\s*|import\s*\(\s*)["']vscode["']/, file);
    assert.equal(text.includes("@runfold/vscode-extension"), false, file);
    assert.doesNotMatch(text, /\bimport\s+type\s+\*\s+as\s+vscode\b/, file);

    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g)) {
      const target = path.resolve(path.dirname(file), match[1]);
      const rel = path.relative(srcRoot, target);
      assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `${file} 越界引用：${match[1]}`);
    }
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.equal(deps["@runfold/vscode-extension"], undefined);
  assert.deepEqual(pkg.exports, { ".": "./src/index.ts" }, "Runtime 只允许根入口公共导出");
});

test("包外代码只从 @runfold/agent-runtime 根入口导入，不引用内部深路径", () => {
  const packagesDir = path.dirname(packageRoot);
  for (const sibling of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!sibling.isDirectory() || sibling.name === "agent-runtime") continue;
    for (const file of walk(path.join(packagesDir, sibling.name), [".ts", ".tsx", ".mjs"])) {
      const text = fs.readFileSync(file, "utf8");
      assert.equal(
        text.includes("@runfold/agent-runtime/"),
        false,
        `包外文件不应深路径引用 Runtime：${file}`,
      );
    }
  }
});
