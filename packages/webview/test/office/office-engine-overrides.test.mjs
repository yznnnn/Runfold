import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness.mjs";

let harness;
before(async () => {
  harness = await startHarness();
});
after(async () => {
  await harness?.close();
});

test("XLSX 公式栏覆盖规则命中引擎内部输入框并保持紧凑尺寸", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("xlsx");
  assert.deepEqual(failedResponses, []);
  assert.deepEqual(errors, []);
  const info = await page.evaluate(() => {
    const read = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const style = getComputedStyle(el);
      return {
        height: style.height,
        width: style.width,
        borderTopWidth: style.borderTopWidth,
        borderRadius: style.borderRadius,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
      };
    };
    return {
      nameBox: read('.office-formulabar [data-testid="xlsx-name-box"]'),
      formula: read('.office-formulabar [data-testid="xlsx-formula-input"]'),
      separator: read('.office-formulabar span[aria-hidden="true"]'),
    };
  });
  assert.ok(info.nameBox, "应命中 xlsx-name-box");
  assert.ok(info.formula, "应命中 xlsx-formula-input");
  assert.ok(info.separator, "应命中公式栏分隔 span");
  assert.equal(info.nameBox.height, "24px", "名称框高度应为 24px");
  assert.equal(info.nameBox.width, "56px", "名称框宽度应为 56px");
  assert.equal(info.formula.height, "24px", "公式输入框高度应为 24px");
  assert.equal(info.formula.borderRadius, "4px", "公式输入框圆角应为 4px");
  assert.equal(info.separator.height, "24px", "分隔元素高度应为 24px");
  assert.equal(info.separator.width, "16px", "分隔元素宽度应为 16px");
  await context.close();
});

test("XLSX 粘性滚动层裁剪旧 canvas 溢出，不触发滚动条闪烁", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("xlsx", {
    viewport: { width: 720, height: 420 },
  });
  assert.deepEqual(failedResponses, []);
  assert.deepEqual(errors, []);
  const info = await page.evaluate(() => {
    const scroll = document.querySelector('[data-testid="xlsx-scroll"]');
    const sticky = scroll?.querySelector(":scope > div:has(> canvas)");
    const canvas = sticky?.querySelector(":scope > canvas");
    if (!scroll || !sticky || !canvas) return { missing: true };
    const computed = getComputedStyle(sticky);
    const rect = sticky.getBoundingClientRect();
    const before = {
      cw: scroll.clientWidth,
      ch: scroll.clientHeight,
      sw: scroll.scrollWidth,
      sh: scroll.scrollHeight,
    };
    const prevW = canvas.style.width;
    const prevH = canvas.style.height;
    // 模拟重绘/布局切换期间 canvas 仍保留旧视口尺寸
    canvas.style.width = `${scroll.clientWidth + 200}px`;
    canvas.style.height = `${scroll.clientHeight + 240}px`;
    const inflated = {
      sw: scroll.scrollWidth,
      sh: scroll.scrollHeight,
      cw: scroll.clientWidth,
      ch: scroll.clientHeight,
    };
    canvas.style.width = prevW;
    canvas.style.height = prevH;
    return {
      overflow: computed.overflow,
      stickyWidth: rect.width,
      stickyHeight: rect.height,
      before,
      inflated,
    };
  });
  assert.equal(info.missing, undefined, "应命中 xlsx 粘性滚动层及其 canvas");
  assert.equal(info.overflow, "hidden", "粘性层应裁剪超出视口的 canvas");
  assert.equal(Math.round(info.stickyWidth), info.before.cw, "粘性层宽度应贴合滚动视口");
  assert.equal(Math.round(info.stickyHeight), info.before.ch, "粘性层高度应贴合滚动视口");
  assert.equal(info.inflated.sw, info.before.sw, "旧 canvas 尺寸不应撑大 scrollWidth");
  assert.equal(info.inflated.sh, info.before.sh, "旧 canvas 尺寸不应撑大 scrollHeight");
  assert.equal(info.inflated.cw, info.before.cw, "滚动条不应因旧 canvas 尺寸出现");
  assert.equal(info.inflated.ch, info.before.ch, "横向滚动条不应因旧 canvas 尺寸出现");
  await context.close();
});

test("PPTX 缩略图栏与演讲者备注覆盖规则命中引擎内部 chrome", async () => {
  const { context, page, errors, failedResponses } = await harness.openFormat("pptx");
  assert.deepEqual(failedResponses, []);
  assert.deepEqual(errors, []);
  const info = await page.evaluate(() => {
    const root = document.querySelector('[data-testid="pptx-worker-editor"]');
    const sidebar = document.querySelector(
      '[data-testid="pptx-worker-editor"] > div > div:has(> aside[aria-label])',
    );
    const hiddenSibling = document.querySelector(
      '[data-testid="pptx-worker-editor"] aside[aria-label] + div',
    );
    const notes = document.querySelector('[data-testid="pptx-notes-textarea"]');
    const label = notes?.closest("label");
    const labelSpan = label?.querySelector("span");
    return {
      rootExists: Boolean(root),
      sidebarBg: sidebar ? getComputedStyle(sidebar).backgroundColor : null,
      hiddenDisplay: hiddenSibling ? getComputedStyle(hiddenSibling).display : null,
      notesHeight: notes ? getComputedStyle(notes).height : null,
      notesResize: notes ? getComputedStyle(notes).resize : null,
      notesBorder: notes ? getComputedStyle(notes).borderTopWidth : null,
      labelPadding: label ? getComputedStyle(label).padding : null,
      labelText: label?.textContent?.trim() ?? "",
      labelFontSize: labelSpan ? getComputedStyle(labelSpan).fontSize : null,
    };
  });
  assert.equal(info.rootExists, true, "应命中 pptx-worker-editor");
  assert.equal(info.hiddenDisplay, "none", "缩略图栏底部多余按钮行应隐藏");
  assert.equal(info.sidebarBg, "rgb(238, 241, 245)", "缩略图栏应使用侧栏背景变量回退值");
  assert.equal(info.notesHeight, "36px", "备注输入框高度应压缩为 36px");
  assert.equal(info.notesResize, "none", "备注输入框不应允许拖拽缩放");
  assert.equal(info.labelPadding, "4px 10px", "备注标签应使用紧凑内边距");
  assert.equal(info.labelFontSize, "10px", "备注标签文字应为 10px");
  assert.ok(info.labelText.includes("演讲者备注"), `应命中演讲者备注标签：${info.labelText}`);
  await context.close();
});
