import { test } from "node:test";
import assert from "node:assert/strict";
import { RefRegistry } from "../src/browser/session-refs.ts";

function snapshot(refs) {
  return { refs, text: "", tree: "" };
}

function createPage(initialPresent = true) {
  let present = initialPresent;
  const locators = [];
  const page = {
    locators,
    locator(selector) {
      const loc = {
        selector,
        async count() {
          return present ? 1 : 0;
        },
        first() {
          return loc;
        },
      };
      locators.push(loc);
      return loc;
    },
  };
  return {
    page,
    locators,
    setPresent(value) {
      present = value;
    },
  };
}

test("replace 重建 ref 映射，resolve 校验并返回 locator 与标签", async () => {
  const registry = new RefRegistry();
  registry.replace(
    snapshot([
      { ref: "e1", label: "登录按钮" },
      { ref: "e2", label: "输入框" },
    ]),
  );
  const { page, locators } = createPage();

  const resolved = await registry.resolve(page, " e1 ");
  assert.equal(resolved.label, "登录按钮");
  assert.equal(resolved.locator, locators[0]);
  assert.equal(locators[0].selector, '[data-native-agent-ref="e1"]');
});

test("resolve 拒绝非法格式与未注册的 ref", async () => {
  const registry = new RefRegistry();
  registry.replace(snapshot([{ ref: "e1", label: "按钮" }]));
  const { page } = createPage();

  await assert.rejects(() => registry.resolve(page, "x1"), /ref 格式无效：x1/);
  await assert.rejects(() => registry.resolve(page, ""), /ref 格式无效/);
  await assert.rejects(() => registry.resolve(page, "e9"), /ref e9 已失效/);
});

test("DOM 中已失效的 ref 会清理缓存并持续判为失效", async () => {
  const registry = new RefRegistry();
  registry.replace(snapshot([{ ref: "e1", label: "按钮" }]));
  const { page, setPresent } = createPage(false);

  await assert.rejects(() => registry.resolve(page, "e1"), /ref e1 已失效/);
  setPresent(true);
  await assert.rejects(() => registry.resolve(page, "e1"), /ref e1 已失效/);

  registry.replace(snapshot([{ ref: "e1", label: "按钮" }]));
  assert.equal((await registry.resolve(page, "e1")).label, "按钮");
});

test("replace 覆盖旧映射，clear 清空全部 ref", async () => {
  const registry = new RefRegistry();
  registry.replace(snapshot([{ ref: "e1", label: "旧" }]));
  registry.replace(snapshot([{ ref: "e2", label: "新" }]));
  const { page } = createPage();

  await assert.rejects(() => registry.resolve(page, "e1"), /ref e1 已失效/);
  assert.equal((await registry.resolve(page, "e2")).label, "新");

  registry.clear();
  await assert.rejects(() => registry.resolve(page, "e2"), /ref e2 已失效/);
});
