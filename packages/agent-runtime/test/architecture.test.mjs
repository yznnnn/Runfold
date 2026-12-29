import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(packageRoot, "src");

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(file));
    else if (file.endsWith(".ts")) out.push(file);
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
});
