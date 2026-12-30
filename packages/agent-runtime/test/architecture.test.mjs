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

test("vscode-extension 不跳层依赖内核、模型与存储包，统一经 agent-runtime 门面接入", () => {
  const packagesDir = path.dirname(packageRoot);
  const extensionDir = path.join(packagesDir, "vscode-extension");
  const forbiddenPackages = ["@runfold/agent-core", "@runfold/llm", "@runfold/storage"];
  for (const file of walk(path.join(extensionDir, "src"))) {
    const text = fs.readFileSync(file, "utf8");
    for (const name of forbiddenPackages) {
      assert.equal(
        new RegExp(`["']${name}(?:/[^"']*)?["']`).test(text),
        false,
        `${file} 不应直接引用 ${name}，请从 @runfold/agent-runtime 根入口导入`,
      );
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(extensionDir, "package.json"), "utf8"));
  for (const name of forbiddenPackages) {
    assert.equal(pkg.dependencies?.[name], undefined);
    assert.equal(pkg.devDependencies?.[name], undefined);
  }
});

test("agent-core 模块依赖方向：shared 为纯底座，context 与 tool 互不依赖，session 单向编排", () => {
  const packagesDir = path.dirname(packageRoot);
  const coreSrc = path.join(packagesDir, "agent-core", "src");
  const allowedTargets = {
    shared: new Set(["shared"]),
    context: new Set(["context", "shared"]),
    tool: new Set(["tool", "shared"]),
    session: new Set(["session", "context", "tool", "shared"]),
  };
  for (const [module, allowed] of Object.entries(allowedTargets)) {
    for (const file of walk(path.join(coreSrc, module))) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g)) {
        const target = path.resolve(path.dirname(file), match[1]);
        const rel = path.relative(coreSrc, target).replace(/\\/g, "/");
        if (rel.startsWith("..")) continue;
        const targetModule = rel.split("/")[0];
        assert.ok(
          allowed.has(targetModule),
          `${file} 不应依赖 ${targetModule} 模块：${match[1]}`,
        );
      }
    }
  }
});

test("llm 独立拥有模型契约，agent-core 仅从 @runfold/llm/contract 引用类型", () => {
  const packagesDir = path.dirname(packageRoot);
  const llmDir = path.join(packagesDir, "llm");
  const coreDir = path.join(packagesDir, "agent-core");

  const llmPkg = JSON.parse(fs.readFileSync(path.join(llmDir, "package.json"), "utf8"));
  const llmDeps = {
    ...llmPkg.dependencies,
    ...llmPkg.devDependencies,
    ...llmPkg.peerDependencies,
  };
  assert.equal(llmDeps["@runfold/agent-core"], undefined, "llm 不应依赖 agent-core");

  const contractSource = fs.readFileSync(path.join(llmDir, "src", "contract.ts"), "utf8");
  assert.doesNotMatch(contractSource, /\bfrom\s*["']|\bimport\s*\(/, "contract.ts 不应引用外部模块");

  for (const llmFile of walk(path.join(llmDir, "src"))) {
    const text = fs.readFileSync(llmFile, "utf8");
    assert.equal(text.includes("@runfold/agent-core"), false, `llm 不应引用 agent-core：${llmFile}`);
  }

  for (const coreFile of walk(path.join(coreDir, "src"))) {
    const text = fs.readFileSync(coreFile, "utf8");
    for (const match of text.matchAll(/(?:import|export)\s+([^;]*?)\s+from\s*["'](@runfold\/llm[^"']*)["']/g)) {
      const clause = match[1].trim();
      const specifier = match[2];
      assert.equal(specifier, "@runfold/llm/contract", `core 只能引用 llm 纯契约子入口：${coreFile}`);
      assert.ok(clause.startsWith("type "), `core 对 llm 契约只能做类型引用：${coreFile}`);
    }
  }
});
