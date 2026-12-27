import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startHarness, menuLabels, readMenu, dirtyCount } from "./harness.mjs";

let harness;
before(async () => {
  harness = await startHarness();
});
after(async () => {
  await harness?.close();
});

async function readSubmenu(page) {
  return page.evaluate(() => {
    const menu = document.querySelector(".office-context-submenu");
    if (!menu) return null;
    return [...menu.querySelectorAll(".office-context-menu-item")].map((el) => ({
      label: el.textContent?.trim() ?? "",
      disabled: el.getAttribute("aria-disabled") === "true",
      active: el.classList.contains("active"),
    }));
  });
}

async function clickSubmenuItem(page, label) {
  await page
    .locator(".office-context-submenu .office-context-menu-item", {
      hasText: new RegExp(`^${label}$`),
    })
    .click();
}

test("DOCX 添加批注：菜单内输入批注内容并提交", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("docx");
  const title = page.getByText("Runfold Office 演示文档").first();
  const box = await title.boundingBox();
  assert.ok(box, "应能定位标题");
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 110, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  const dirtyBefore = await dirtyCount(page);
  await page.mouse.click(box.x + 40, box.y + box.height / 2, { button: "right" });
  await page.waitForTimeout(600);
  await page.locator(".office-context-menu-item", { hasText: /^添加批注…$/ }).click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator(".office-context-comment").count(), 1, "应切换为批注输入界面");
  assert.equal(await page.locator(".office-context-menu").count(), 1, "批注输入时菜单保持打开");
  const submit = page.locator(".office-context-comment button[type=submit]");
  assert.equal(await submit.isDisabled(), true, "批注为空时确定按钮禁用");
  await page.locator(".office-context-comment-input").fill("请核对标题文案");
  assert.equal(await submit.isDisabled(), false, "输入内容后确定按钮可用");
  await submit.click();
  await page.waitForTimeout(1200);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "提交后菜单应关闭");
  assert.equal(await page.locator(".office-status.error").count(), 0, "添加批注不应报错");
  assert.ok((await dirtyCount(page)) > dirtyBefore, "添加批注应触发文档脏状态");
  assert.deepEqual(failedResponses, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test("DOCX 表格选区：表格子菜单可用并可通过官方 tableAction 插入行", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("docx", {
    fixture: "table.docx",
  });
  const cell = page.getByText("表格 A1").first();
  const box = await cell.boundingBox();
  assert.ok(box, "应能定位表格单元格文本");
  await page.mouse.click(box.x + 20, box.y + box.height / 2, { button: "right" });
  await page.waitForTimeout(700);
  assert.equal(
    await menuLabels(page),
    "添加到对话|剪切|复制|粘贴|仅粘贴为纯文本|删除|添加批注…|表格|全选",
    "表格选区应出现表格子菜单",
  );
  const tableItem = page.locator(".office-context-menu-item", { hasText: /^表格$/ });
  await tableItem.hover();
  await page.waitForTimeout(350);
  const submenu = await readSubmenu(page);
  assert.ok(submenu, "应显示表格子菜单");
  assert.equal(
    submenu.map((item) => item.label).join("|"),
    "在上方插入行|在下方插入行|在左侧插入列|在右侧插入列|删除行|删除列|合并单元格|拆分单元格|删除表格",
    "表格子菜单应包含完整表格操作",
  );
  const byLabel = Object.fromEntries(submenu.map((item) => [item.label, item.disabled]));
  assert.equal(byLabel["在上方插入行"], false, "单元格内上方插入行应可用");
  assert.equal(byLabel["合并单元格"], true, "单选单元格时合并禁用");
  assert.equal(byLabel["拆分单元格"], false, "未合并单元格时拆分仍由引擎判定为可用");
  const dirtyBefore = await dirtyCount(page);
  await clickSubmenuItem(page, "在上方插入行");
  await page.waitForTimeout(1200);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "执行表格命令后菜单关闭");
  assert.equal(await page.locator(".office-status.error").count(), 0, "插入行不应报错");
  assert.ok((await dirtyCount(page)) > dirtyBefore, "插入行应触发文档脏状态");
  assert.deepEqual(failedResponses, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test("XLSX 高级项：插入/删除行列、数字格式子菜单与键盘展开", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("xlsx");
  const scroll = page.locator('[data-testid="xlsx-scroll"]');
  const box = await scroll.boundingBox();
  assert.ok(box, "应能定位 XLSX 网格");
  await page.mouse.click(box.x + 70, box.y + 34, { button: "right" });
  await page.waitForTimeout(700);
  const labels = await menuLabels(page);
  assert.ok(labels?.includes("在上方插入行"), "应包含插入行");
  assert.ok(labels?.includes("删除列"), "应包含删除列");
  assert.ok(labels?.includes("数字格式"), "应包含数字格式子菜单");

  // 悬停展开数字格式
  const numberItem = page.locator(".office-context-menu-item", { hasText: /^数字格式$/ });
  await numberItem.hover();
  await page.waitForTimeout(350);
  const submenu = await readSubmenu(page);
  assert.ok(submenu, "应显示数字格式子菜单");
  assert.equal(
    submenu.map((item) => item.label).join("|"),
    "常规|数值|百分比|货币|日期|时间|文本",
    "数字格式子菜单选项应完整",
  );
  assert.ok(submenu.every((item) => !item.disabled), "单元格选区下数字格式应全部可用");

  const dirtyBefore = await dirtyCount(page);
  await clickSubmenuItem(page, "百分比");
  await page.waitForTimeout(1000);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "执行后菜单关闭");
  assert.equal(await page.locator(".office-status.error").count(), 0, "数字格式命令不应报错");
  assert.ok((await dirtyCount(page)) > dirtyBefore, "数字格式应触发工作簿脏状态");

  // 键盘展开子菜单：右键 -> ArrowDown 到添加对话 -> 再按向下找到数字格式 -> ArrowRight 展开
  await page.mouse.click(box.x + 70, box.y + 34, { button: "right" });
  await page.waitForTimeout(700);
  const itemCount = (await readMenu(page))?.items.length ?? 0;
  for (let i = 0; i < itemCount; i++) {
    await page.keyboard.press("ArrowDown");
    const activeLabel = await page.evaluate(() => {
      const el = document.querySelector(".office-context-menu .office-context-menu-item.active");
      return el?.textContent?.trim() ?? "";
    });
    if (activeLabel === "数字格式") {
      break;
    }
  }
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(350);
  const kbSubmenu = await readSubmenu(page);
  assert.ok(kbSubmenu, "ArrowRight 应展开数字格式子菜单");
  assert.equal(kbSubmenu.length, 7, "键盘展开后子菜单项完整");
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(250);
  assert.equal(await readSubmenu(page), null, "ArrowLeft 应收起子菜单");
  await page.keyboard.press("Escape");

  assert.deepEqual(failedResponses, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test("PPTX 形状选区：层级子菜单与删除对象", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("pptx");
  const canvas = page.locator('[data-testid="pptx-slide-canvas"]');
  const box = await canvas.boundingBox();
  assert.ok(box, "应能定位 PPTX 画布");
  // 该位置命中图形（非文本），右键应选中形状并展示形状菜单
  await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.38, { button: "right" });
  await page.waitForTimeout(800);
  assert.equal(await menuLabels(page), "添加到对话|删除对象|层级", "形状菜单应包含删除对象与层级");
  const zItem = page.locator(".office-context-menu-item", { hasText: /^层级$/ });
  await zItem.hover();
  await page.waitForTimeout(350);
  const submenu = await readSubmenu(page);
  assert.ok(submenu, "应显示层级子菜单");
  assert.equal(
    submenu.map((item) => item.label).join("|"),
    "置于顶层|上移一层|下移一层|置于底层",
    "层级子菜单项应完整",
  );
  assert.ok(
    submenu.some((item) => !item.disabled),
    "形状选区下至少有一个层级操作可用",
  );
  const dirtyBefore = await dirtyCount(page);
  const enabledItem = submenu.find((item) => !item.disabled);
  assert.ok(enabledItem, "应有可用的层级操作");
  await clickSubmenuItem(page, enabledItem.label);
  await page.waitForTimeout(1000);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "执行层级命令后菜单关闭");
  assert.equal(await page.locator(".office-status.error").count(), 0, "层级命令不应报错");
  assert.ok((await dirtyCount(page)) > dirtyBefore, "调整层级应触发演示文稿脏状态");
  assert.deepEqual(failedResponses, []);
  assert.deepEqual(errors, []);
  await context.close();
});
