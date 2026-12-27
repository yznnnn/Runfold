import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  startHarness,
  readMenu,
  menuLabels,
  clickMenuItem,
  contextMessages,
  dirtyCount,
} from "./harness.mjs";

let harness;
before(async () => {
  harness = await startHarness();
});
after(async () => {
  await harness?.close();
});

async function nativeMenuCount(page, selector) {
  return page.evaluate((sel) => {
    if (sel === "any") {
      return [...document.querySelectorAll('[role="menu"]')].filter(
        (el) => !el.classList.contains("office-context-menu"),
      ).length;
    }
    return document.querySelectorAll(sel).length;
  }, selector);
}

async function dragAcross(page, locator, ratio = 0.66) {
  const box = await locator.boundingBox();
  assert.ok(box, "应能定位可拖拽文本");
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(box.width - 4, box.width * ratio), box.y + box.height / 2, {
    steps: 8,
  });
  await page.mouse.up();
  await page.waitForTimeout(600);
  return box;
}

test("DOCX 自绘右键菜单：选区定位、命令、禁用态与键盘操作", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("docx");
  const title = page.getByText("Runfold Office 演示文档").first();
  const box = await dragAcross(page, title);
  assert.equal(await page.locator(".office-add-context").isDisabled(), false, "拖选标题后按钮可用");

  // 在选区内部右键：保留原选区，不出现任何官方菜单
  await page.mouse.click(box.x + 40, box.y + box.height / 2, { button: "right" });
  await page.waitForTimeout(600);
  const menu = await readMenu(page);
  assert.ok(menu, "应显示自绘菜单");
  assert.equal(
    await menuLabels(page),
    "添加到对话|剪切|复制|粘贴|仅粘贴为纯文本|删除|添加批注…|全选",
    "DOCX 菜单项应齐全",
  );
  assert.equal(menu.items[0].disabled, false, "添加到对话应可用");
  assert.equal(menu.items[2].disabled, false, "复制应可用");
  assert.equal(await nativeMenuCount(page, ".docx-text-context-menu"), 0, "官方 DOCX 菜单不应出现");
  assert.equal(await nativeMenuCount(page, "any"), 0, "不应存在其他官方菜单");

  // 点击添加到对话
  await clickMenuItem(page, "添加到对话");
  await page.waitForTimeout(600);
  let msgs = await contextMessages(page);
  assert.equal(msgs.length, 1, "应发送一次锚点消息");
  assert.equal(msgs[0].anchor.format, "docx");
  assert.ok(msgs[0].anchor.quote?.includes("Runfold"), `摘录应保留原选区：${msgs[0].anchor.quote}`);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "点击后菜单应关闭");

  // 复制
  await dragAcross(page, title);
  await page.mouse.click(box.x + 40, box.y + box.height / 2, { button: "right" });
  await page.waitForTimeout(600);
  await clickMenuItem(page, "复制");
  await page.waitForTimeout(500);
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch((e) => `ERR:${e}`));
  assert.ok(typeof clip === "string" && clip.includes("Runfold"), `剪贴板应含标题：${clip}`);

  // 删除
  await dragAcross(page, title);
  const dirtyBefore = await dirtyCount(page);
  await page.mouse.click(box.x + 40, box.y + box.height / 2, { button: "right" });
  await page.waitForTimeout(600);
  await clickMenuItem(page, "删除");
  await page.waitForTimeout(800);
  assert.equal(await page.locator(".office-status.error").count(), 0, "删除不应报错");
  assert.ok((await dirtyCount(page)) > dirtyBefore, "删除应触发文档修改");
  assert.equal(await page.locator(".office-context-menu").count(), 0, "删除后菜单应关闭");

  // 在选区外右键：光标移到点击位置，删除/复制/添加到对话变禁用
  const second = page.getByText("第二段：原始内容 original text").first();
  const sb = await second.boundingBox();
  assert.ok(sb, "应能定位第二段");
  await page.mouse.click(sb.x + 20, sb.y + sb.height / 2, { button: "right" });
  await page.waitForTimeout(700);
  const outsideMenu = await readMenu(page);
  assert.ok(outsideMenu, "选区外右键仍应显示自绘菜单");
  const byLabel = Object.fromEntries(outsideMenu.items.map((item) => [item.label, item.disabled]));
  assert.equal(byLabel["添加到对话"], true, "无选区时添加到对话禁用");
  assert.equal(byLabel["剪切"], true, "无选区时剪切禁用");
  assert.equal(byLabel["复制"], true, "无选区时复制禁用");
  assert.equal(byLabel["删除"], true, "无选区时删除禁用");
  assert.equal(await page.locator(".office-add-context").isDisabled(), true, "顶栏按钮应同步禁用");
  assert.equal(await nativeMenuCount(page, "any"), 0, "选区外右键也不应出现官方菜单");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "Escape 应关闭菜单");

  // 外部点击关闭 + 键盘导航触发
  const body = page.locator(".office-editor");
  const bodyBox = await body.boundingBox();
  await dragAcross(page, second);
  await page.mouse.click(sb.x + 20, sb.y + sb.height / 2, { button: "right" });
  await page.waitForTimeout(600);
  assert.equal(await page.locator(".office-context-menu").count(), 1, "再次右键菜单应打开");
  await page.mouse.click(bodyBox.x + bodyBox.width - 30, bodyBox.y + 20);
  await page.waitForTimeout(300);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "外部点击应关闭菜单");

  await dragAcross(page, second);
  await page.mouse.click(sb.x + 20, sb.y + sb.height / 2, { button: "right" });
  await page.waitForTimeout(600);
  await page.keyboard.press("ArrowDown");
  const kbMenu = await readMenu(page);
  assert.equal(kbMenu?.items[0]?.active, true, "方向键应高亮第一项");
  const beforeKey = (await contextMessages(page)).length;
  await page.keyboard.press("Enter");
  await page.waitForTimeout(600);
  assert.equal((await contextMessages(page)).length, beforeKey + 1, "Enter 应触发添加到对话");
  assert.equal(await page.locator(".office-context-menu").count(), 0, "Enter 后菜单应关闭");

  assert.deepEqual(failedResponses, [], "不应有失败请求");
  assert.deepEqual(errors, [], "不应有控制台错误");
  await context.close();
});

test("XLSX 自绘右键菜单：网格命中选区、批量选区保留、标签菜单保持引擎行为", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("xlsx");
  const scroll = page.locator('[data-testid="xlsx-scroll"]');
  const box = await scroll.boundingBox();
  assert.ok(box, "应能定位 XLSX 网格");
  await page.mouse.click(box.x + 70, box.y + 34);
  await page.waitForTimeout(300);
  await page.keyboard.down("Shift");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.up("Shift");
  await page.waitForTimeout(400);

  // 在已选多格区域内右键：保留范围
  await page.mouse.click(box.x + 70, box.y + 34, { button: "right" });
  await page.waitForTimeout(600);
  const menu = await readMenu(page);
  assert.ok(menu, "应显示 XLSX 自绘菜单");
  assert.equal(
    await menuLabels(page),
    "添加到对话|剪切|复制|粘贴|仅粘贴为纯文本|清除内容|在上方插入行|在下方插入行|在左侧插入列|在右侧插入列|删除行|删除列|数字格式",
    "XLSX 菜单项应齐全",
  );
  assert.equal(await nativeMenuCount(page, '[data-testid="xlsx-cell-menu"]'), 0, "官方单元格菜单不应出现");
  assert.equal(await nativeMenuCount(page, "any"), 0, "不应有其他官方菜单");

  await clickMenuItem(page, "添加到对话");
  await page.waitForTimeout(600);
  let msgs = await contextMessages(page);
  assert.equal(msgs.length, 1, "应发送一次锚点");
  const rangeAnchor = msgs[0].anchor;
  assert.equal(rangeAnchor.format, "xlsx");
  assert.match(rangeAnchor.range, /^[A-Z]+\d+:[A-Z]+\d+$/, `应保留多格选区：${rangeAnchor.range}`);
  assert.ok(rangeAnchor.sheet, "锚点应包含工作表");

  // 在选区外右键：官方插件命中测试应把选区移到点击的单格
  await page.mouse.click(box.x + 190, box.y + 90, { button: "right" });
  await page.waitForTimeout(700);
  assert.ok(await readMenu(page), "选区外右键应显示自绘菜单");
  await clickMenuItem(page, "添加到对话");
  await page.waitForTimeout(600);
  msgs = await contextMessages(page);
  assert.equal(msgs.length, 2, "应再发送一次锚点");
  const singleAnchor = msgs[1].anchor;
  assert.match(singleAnchor.range, /^[A-Z]+\d+$/, `应选中点击处的单个单元格：${singleAnchor.range}`);
  assert.notEqual(singleAnchor.range, rangeAnchor.range, "选区应移动到点击处");

  // 复制命令不报错
  await page.mouse.click(box.x + 70, box.y + 34, { button: "right" });
  await page.waitForTimeout(600);
  await clickMenuItem(page, "复制");
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".office-status.error").count(), 0, "复制不应报错");

  // 工作表标签右键仍走引擎原生菜单
  const tab = page.locator('[data-testid="xlsx-sheet-tabs"] [role="tab"]').first();
  const tabBox = await tab.boundingBox();
  assert.ok(tabBox, "应能定位工作表标签");
  await page.mouse.click(tabBox.x + tabBox.width / 2, tabBox.y + tabBox.height / 2, {
    button: "right",
  });
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".office-context-menu").count(), 0, "标签右键不显示自绘菜单");
  assert.ok(
    await page.locator('[data-testid="xlsx-sheet-tab-menu"]').count(),
    "标签右键应保留引擎菜单",
  );
  await page.keyboard.press("Escape");

  assert.deepEqual(failedResponses, [], "不应有失败请求");
  assert.deepEqual(errors, [], "不应有控制台错误");
  await context.close();
});

test("PPTX 自绘右键菜单：文本选区、形状命中与无选区禁用态", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("pptx");
  const canvas = page.locator('[data-testid="pptx-slide-canvas"]');
  const box = await canvas.boundingBox();
  assert.ok(box, "应能定位 PPTX 画布");
  const y = box.y + box.height * 0.265;

  // 拖选文本后再右键
  await page.mouse.move(box.x + box.width * 0.42, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.66, y, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  assert.equal(await page.locator(".office-add-context").isDisabled(), false, "选中文本后按钮可用");
  await page.mouse.click(box.x + box.width * 0.5, y, { button: "right" });
  await page.waitForTimeout(700);
  const menu = await readMenu(page);
  assert.ok(menu, "应显示 PPTX 自绘菜单");
  assert.equal(
    await menuLabels(page),
    "添加到对话|剪切|复制|粘贴|仅粘贴为纯文本",
    "PPTX 文本菜单项应齐全",
  );
  assert.equal(menu.items[0].disabled, false, "添加到对话应可用");
  assert.equal(await nativeMenuCount(page, "any"), 0, "官方 PPTX 菜单不应出现");

  await clickMenuItem(page, "添加到对话");
  await page.waitForTimeout(700);
  let msgs = await contextMessages(page);
  assert.equal(msgs.length, 1, "应发送一次锚点");
  assert.equal(msgs[0].anchor.format, "pptx");
  assert.equal(msgs[0].anchor.target, "text");
  assert.ok(msgs[0].anchor.quote, "锚点应包含摘录");
  assert.equal(await page.locator(".office-context-menu").count(), 0, "点击后菜单应关闭");

  // 折叠选区后右键文本：官方插件选中指针处文本（折叠光标），剪切/复制禁用
  await page.mouse.click(box.x + box.width * 0.5, y);
  await page.waitForTimeout(500);
  await page.mouse.click(box.x + box.width * 0.5, y, { button: "right" });
  await page.waitForTimeout(700);
  const collapsedMenu = await readMenu(page);
  assert.ok(collapsedMenu, "无选区时右键文本仍显示自绘菜单");
  const byLabel = Object.fromEntries(collapsedMenu.items.map((item) => [item.label, item.disabled]));
  assert.equal(byLabel["剪切"], true, "折叠光标时剪切禁用");
  assert.equal(byLabel["复制"], true, "折叠光标时复制禁用");
  assert.equal(await nativeMenuCount(page, "any"), 0, "折叠光标右键也不应出现官方菜单");

  assert.deepEqual(failedResponses, [], "不应有失败请求");
  assert.deepEqual(errors, [], "不应有控制台错误");
  await context.close();
});
