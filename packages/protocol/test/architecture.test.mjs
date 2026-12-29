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

function importSpecifiers(text) {
  const specifiers = [];
  for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

test("@runfold/protocol 源码只包含纯数据契约，不依赖 storage、llm、vscode 或 node: 模块", () => {
  const files = walk(srcRoot);
  assert.ok(files.length >= 4, "protocol 源文件应存在");

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const specifier of importSpecifiers(text)) {
      assert.ok(
        specifier !== "@runfold/storage" && !specifier.startsWith("@runfold/storage/"),
        `${file} 不应依赖 @runfold/storage：${specifier}`,
      );
      assert.ok(
        specifier !== "@runfold/llm" && !specifier.startsWith("@runfold/llm/"),
        `${file} 不应依赖 @runfold/llm：${specifier}`,
      );
      assert.ok(
        specifier !== "vscode" && !specifier.startsWith("vscode/"),
        `${file} 不应依赖 vscode：${specifier}`,
      );
      assert.ok(!specifier.startsWith("node:"), `${file} 不应依赖 Node 内置模块：${specifier}`);

      if (specifier.startsWith(".")) {
        const target = path.resolve(path.dirname(file), specifier);
        const rel = path.relative(srcRoot, target);
        assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `${file} 越界引用：${specifier}`);
      }
    }
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.equal(deps["@runfold/storage"], undefined);
  assert.equal(deps["@runfold/llm"], undefined);
});
