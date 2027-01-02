import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ModalStack } from "../src/ui/modal-stack.ts";

test("ModalStack 按栈顶优先关闭，closeOnEscape=false 时不穿透到下层", () => {
  const stack = new ModalStack();
  const closed = [];
  const off1 = stack.push({ id: Symbol("a"), closeOnEscape: true, onEscape: () => closed.push("a") });
  stack.push({ id: Symbol("b"), closeOnEscape: false, onEscape: () => closed.push("b") });

  assert.equal(stack.size(), 2);
  assert.equal(stack.handleEscape(), true);
  assert.deepEqual(closed, [], "顶层 closeOnEscape=false 时不关闭也不穿透");

  const offTop = stack.push({ id: Symbol("c"), closeOnEscape: true, onEscape: () => closed.push("c") });
  stack.handleEscape();
  assert.deepEqual(closed, ["c"]);

  offTop();
  stack.handleEscape();
  assert.deepEqual(closed, ["c"]);

  // 先注销底层不影响后续栈顶顺序
  off1();
  assert.equal(stack.handleEscape(), true);
  assert.deepEqual(closed, ["c"]);
  stack.handleEscape();
  assert.deepEqual(closed, ["c"]);

  // 清理栈顶 closeOnEscape=false 项后无弹层时 handleEscape 返回 false
  const s2 = new ModalStack();
  assert.equal(s2.handleEscape(), false);
});

test("src/ui 基础原语目录不反向依赖宿主通道或协议包", () => {
  const uiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/ui");
  const files = fs.readdirSync(uiDir).filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"));
  assert.ok(files.length >= 2);
  for (const file of files) {
    const text = fs.readFileSync(path.join(uiDir, file), "utf8");
    for (const forbidden of ["vscodeApi", "/channel", "@runfold/protocol"]) {
      assert.equal(
        text.includes(forbidden),
        false,
        `${file} 不应依赖 ${forbidden}（保持通用 UI 原语纯净）`,
      );
    }
  }
});
