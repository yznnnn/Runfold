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

test("@runfold/runtime 源码不依赖 vscode、扩展宿主包或越出本包目录", () => {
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

test("包外代码只从 @runfold/runtime 根入口导入，不引用内部深路径", () => {
  const packagesDir = path.dirname(packageRoot);
  for (const sibling of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!sibling.isDirectory() || sibling.name === "runtime") continue;
    for (const file of walk(path.join(packagesDir, sibling.name), [".ts", ".tsx", ".mjs"])) {
      const text = fs.readFileSync(file, "utf8");
      assert.equal(
        text.includes("@runfold/runtime/"),
        false,
        `包外文件不应深路径引用 Runtime：${file}`,
      );
    }
  }
});

test("vscode-extension 不跳层依赖内核、模型与存储包，统一经 @runfold/runtime 门面接入", () => {
  const packagesDir = path.dirname(packageRoot);
  const extensionDir = path.join(packagesDir, "vscode-extension");
  const forbiddenPackages = ["@runfold/core", "@runfold/llm", "@runfold/storage"];
  for (const file of walk(path.join(extensionDir, "src"))) {
    const text = fs.readFileSync(file, "utf8");
    for (const name of forbiddenPackages) {
      assert.equal(
        new RegExp(`["']${name}(?:/[^"']*)?["']`).test(text),
        false,
        `${file} 不应直接引用 ${name}，请从 @runfold/runtime 根入口导入`,
      );
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(extensionDir, "package.json"), "utf8"));
  for (const name of forbiddenPackages) {
    assert.equal(pkg.dependencies?.[name], undefined);
    assert.equal(pkg.devDependencies?.[name], undefined);
  }
});

test("core 模块依赖方向：shared 为纯底座，context 与 tool 互不依赖，session 单向编排", () => {
  const packagesDir = path.dirname(packageRoot);
  const coreSrc = path.join(packagesDir, "core", "src");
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

test("llm 独立拥有模型契约，@runfold/core 仅从 @runfold/llm/contract 引用类型", () => {
  const packagesDir = path.dirname(packageRoot);
  const llmDir = path.join(packagesDir, "llm");
  const coreDir = path.join(packagesDir, "core");

  const llmPkg = JSON.parse(fs.readFileSync(path.join(llmDir, "package.json"), "utf8"));
  const llmDeps = {
    ...llmPkg.dependencies,
    ...llmPkg.devDependencies,
    ...llmPkg.peerDependencies,
  };
  assert.equal(llmDeps["@runfold/core"], undefined, "llm 不应依赖 @runfold/core");

  const contractSource = fs.readFileSync(path.join(llmDir, "src", "contract.ts"), "utf8");
  assert.doesNotMatch(contractSource, /\bfrom\s*["']|\bimport\s*\(/, "contract.ts 不应引用外部模块");

  for (const llmFile of walk(path.join(llmDir, "src"))) {
    const text = fs.readFileSync(llmFile, "utf8");
    assert.equal(text.includes("@runfold/core"), false, `llm 不应引用 @runfold/core：${llmFile}`);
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

test("storage 只管存储机制：不依赖 llm，不调用 core 业务函数，领域配置类归属 runtime", () => {
  const packagesDir = path.dirname(packageRoot);
  const storageDir = path.join(packagesDir, "storage");
  const srcDir = path.join(storageDir, "src");
  const pkg = JSON.parse(fs.readFileSync(path.join(storageDir, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.equal(deps["@runfold/llm"], undefined, "storage package.json 不应依赖 @runfold/llm");

  // 除无状态字节工具 sniffImageMime 外，storage 对 core 只能 import type
  const allowedCoreValues = new Set(["sniffImageMime"]);
  for (const file of walk(srcDir)) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/(?:import|export)\s+([^;]*?)\s+from\s*["'](@runfold\/[^"']+)["']/g)) {
      const clause = match[1].trim();
      const specifier = match[2];
      assert.ok(!specifier.startsWith("@runfold/llm"), `${file} 不应引用 ${specifier}`);
      if (specifier === "@runfold/core") {
        if (clause.startsWith("type ")) continue;
        const braces = clause.match(/^\{([\s\S]*)\}$/);
        assert.ok(braces, `${file} 对 core 不应使用默认或命名空间导入`);
        for (const rawItem of braces[1].split(",")) {
          const item = rawItem.trim();
          if (!item || item.startsWith("type ")) continue;
          const name = item.split(/\s+as\s+/)[0].trim();
          assert.ok(allowedCoreValues.has(name), `${file} 不应从 core 导入业务值 ${name}`);
        }
      }
    }
  }

  const indexSource = fs.readFileSync(path.join(srcDir, "index.ts"), "utf8");
  assert.equal(indexSource.includes("./settings/"), false, "storage 不应导出领域 settings 模块");
  assert.equal(fs.existsSync(path.join(srcDir, "settings")), false, "storage/src 下不应保留 settings 领域目录");
});

test("宿主平级托管 webview 与 runtime：webview 与 runtime 互不引用，webview 根入口保持纯 Node 可加载", () => {
  const packagesDir = path.dirname(packageRoot);
  const webviewDir = path.join(packagesDir, "webview");

  // runtime 与 webview 互不感知对方包名或源码路径
  for (const file of walk(path.join(packageRoot, "src"))) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes("@runfold/webview"), false, `runtime 不应引用 @runfold/webview：${file}`);
  }
  for (const file of walk(path.join(webviewDir, "src"))) {
    const text = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      text,
      /(?:from\s*|import\s*\(\s*)["'](?:vscode|@runfold\/runtime[^"']*|@runfold\/agent-runtime[^"']*)["']/,
      file,
    );
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g)) {
      const target = path.resolve(path.dirname(file), match[1]);
      const rel = path.relative(path.join(webviewDir, "src"), target);
      assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `webview 越界引用其他包：${file}`);
    }
  }

  // webview 供宿主装载的根入口与清单模块不得直接触碰 DOM 全局
  for (const rel of ["src/index.ts", "src/host/manifest.ts"]) {
    const text = fs.readFileSync(path.join(webviewDir, rel), "utf8");
    assert.doesNotMatch(text, /\bwindow\.|\bdocument\.|\bacquireVsCodeApi\b/, rel);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(webviewDir, "package.json"), "utf8"));
  assert.deepEqual(pkg.exports, { ".": "./src/index.ts" });
});
