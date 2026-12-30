import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveWorkspacePath } from "../src/host/workspace-root.ts";

const root = path.resolve("/workspace/project");

test("resolveWorkspacePath 相对路径基于工作区根目录解析，允许 ../ 越出工作区", () => {
  assert.equal(resolveWorkspacePath(root, "src/index.ts"), path.join(root, "src/index.ts"));
  const outside = path.resolve(root, "../other/file.txt");
  assert.equal(resolveWorkspacePath(root, "../other/file.txt"), outside);
});

test("resolveWorkspacePath 支持绝对路径，且不要求已打开工作区", () => {
  const absolute = path.resolve("/tmp/runfold-test.txt");
  assert.equal(resolveWorkspacePath(root, absolute), absolute);
  assert.equal(resolveWorkspacePath("", absolute), absolute);
});

test("resolveWorkspacePath 相对路径在未打开工作区时报错，空路径报错", () => {
  assert.throws(() => resolveWorkspacePath("", "src/a.ts"), /没有打开工作区/);
  assert.throws(() => resolveWorkspacePath(root, "   "), /path 不能为空/);
});
