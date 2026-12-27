import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  startHarness,
  sendRpc,
  saveMessages,
  dirtyCount,
  officeState,
  clickMenuItem,
  contextMessages,
} from "./harness.mjs";

let harness;
before(async () => {
  harness = await startHarness();
});
after(async () => {
  await harness?.close();
});

test("三种格式都能打开，加载 zh-CN 语言包且无资源报错", async () => {
  const expectations = {
    docx: "docx-i18n",
    xlsx: "xlsx-i18n",
    pptx: "pptx-i18n",
  };
  for (const [format, i18nPkg] of Object.entries(expectations)) {
    const requestedBefore = harness.requested.length;
    const { context, page, errors, failedResponses } = await harness.openFormat(format);
    assert.deepEqual(failedResponses, [], `${format}: 不应有失败请求`);
    assert.deepEqual(errors, [], `${format}: 不应有控制台错误`);
    const requested = harness.requested.slice(requestedBefore);
    assert.ok(
      requested.some((p) => p.includes(i18nPkg) && p.endsWith("zh-CN.mjs")),
      `${format}: 应加载 ${i18nPkg}/zh-CN`,
    );
    const state = await officeState(page);
    assert.equal(state.ready, true, `${format}: 文档应就绪`);
    assert.ok(await page.locator(".office-root").count(), `${format}: 应渲染 Office 根节点`);
    assert.ok(await page.locator(".office-bar .office-tool").count(), `${format}: 应渲染自绘工具栏`);
    const saved = await saveMessages(page);
    assert.equal(saved.length, 0, `${format}: 初次打开不应触发保存`);
    await context.close();
  }
});

async function toolbarIcons(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".office-bar .office-tool svg")].map((svg) =>
      [...svg.classList].find((name) => name.startsWith("lucide-")) ?? "",
    ),
  );
}

test("工具栏按格式渲染对应命令", async () => {
  {
    const { context, page } = await harness.openFormat("docx");
    const icons = await toolbarIcons(page);
    for (const icon of [
      "lucide-undo-2",
      "lucide-redo-2",
      "lucide-letter-b",
      "lucide-italic",
      "lucide-underline",
      "lucide-strikethrough",
      "lucide-minus",
      "lucide-plus",
    ]) {
      assert.ok(icons.includes(icon), `docx: 工具栏应包含 ${icon}，实际 ${icons.join(",")}`);
    }
    assert.ok(!icons.includes("lucide-play"), "docx: 不应有放映按钮");
    await context.close();
  }
  {
    const { context, page } = await harness.openFormat("xlsx");
    assert.ok(await page.locator(".office-formulabar").count(), "xlsx: 应有公式栏");
    const icons = await toolbarIcons(page);
    for (const icon of ["lucide-undo-2", "lucide-redo-2", "lucide-letter-b", "lucide-italic", "lucide-strikethrough"]) {
      assert.ok(icons.includes(icon), `xlsx: 工具栏应包含 ${icon}，实际 ${icons.join(",")}`);
    }
    assert.ok(!icons.includes("lucide-underline"), "xlsx: 不应有下划线按钮");
    await context.close();
  }
  {
    const { context, page } = await harness.openFormat("pptx");
    const icons = await toolbarIcons(page);
    for (const icon of [
      "lucide-undo-2",
      "lucide-redo-2",
      "lucide-letter-b",
      "lucide-italic",
      "lucide-underline",
      "lucide-square-plus",
      "lucide-trash",
      "lucide-play",
    ]) {
      assert.ok(icons.includes(icon), `pptx: 工具栏应包含 ${icon}，实际 ${icons.join(",")}`);
    }
    await context.close();
  }
});

function proposedOnly(list) {
  return (list || []).filter((item) => item.state === "proposed");
}

test("DOCX 提案：提交、拒绝保留原文、接受后写回并保存", async () => {
  const { context, page } = await harness.openFormat("docx");
  const before = await sendRpc(page, "read_state", {});
  assert.equal(before.ok, true, `read_state 应成功：${before.error}`);

  const rejected = await sendRpc(page, "propose", {
    proposals: [{ id: "reject-1", find: "第三段：等待 Agent 编辑。", replace: "第三段：已改写。" }],
  });
  assert.equal(rejected.ok, true, `拒绝前提案应成功：${rejected.error}`);
  assert.equal(rejected.result.proposals.length, 1, "应产生 1 条提案");
  assert.ok(await page.locator(".office-proposals").count(), "应显示提案面板");
  const rejectDecision = await sendRpc(page, "proposal_decision", { action: "reject", ids: ["reject-1"] });
  assert.equal(rejectDecision.ok, true, `拒绝应成功：${rejectDecision.error}`);
  assert.equal(rejectDecision.result.proposals.length, 0, "拒绝后提案列表应清空");
  const stillThere = await sendRpc(page, "propose", {
    proposals: [{ id: "reject-2", find: "第三段：等待 Agent 编辑。", replace: "第三段：已改写。" }],
  });
  assert.equal(stillThere.ok, true, "拒绝后原文应保留，可再次命中");
  await sendRpc(page, "proposal_decision", { action: "withdraw", ids: ["reject-2"] });

  const proposed = await sendRpc(page, "propose", {
    proposals: [{ id: "accept-1", find: "original text", replace: "updated text" }],
  });
  assert.equal(proposed.ok, true, `提案应成功：${proposed.error}`);
  const savesBefore = (await saveMessages(page)).length;
  const accepted = await sendRpc(page, "proposal_decision", { action: "accept", ids: ["accept-1"] });
  assert.equal(accepted.ok, true, `接受应成功：${accepted.error}`);
  assert.equal(accepted.result.proposals.length, 0, "接受后提案列表应清空");
  const saves = await saveMessages(page);
  assert.equal(saves.length, savesBefore + 1, "接受提案后应触发保存");
  assert.equal(saves[saves.length - 1].reason, "proposal-accept", "保存原因为 proposal-accept");
  const afterAccept = await sendRpc(page, "read_state", {});
  assert.equal(afterAccept.ok, true);
  assert.notEqual(afterAccept.result.version, before.result.version, "接受后文档版本应变化");
  const oldText = await sendRpc(page, "propose", {
    proposals: [{ id: "old-1", find: "original text", replace: "x" }],
  });
  assert.equal(oldText.ok, false, "旧文本已被替换，不应再命中");
  await context.close();
});

test("XLSX 提案：写入单元格、接受后保存且版本变化", async () => {
  const { context, page } = await harness.openFormat("xlsx");
  const before = await sendRpc(page, "read_state", {});
  assert.equal(before.ok, true, `read_state 应成功：${before.error}`);
  const rejected = await sendRpc(page, "propose", {
    proposals: [{ id: "x-rej", cell: "B3", value: "999", note: "临时" }],
  });
  assert.equal(rejected.ok, true, `XLSX 提案应成功：${rejected.error}`);
  assert.equal(rejected.result.proposals.length, 1);
  const rejectId = rejected.result.proposals[0].id;
  const rejectDecision = await sendRpc(page, "proposal_decision", { action: "reject", ids: [rejectId] });
  assert.equal(rejectDecision.ok, true, `拒绝应成功：${rejectDecision.error}`);
  assert.equal(proposedOnly(rejectDecision.result.proposals).length, 0, "拒绝后不应再有待处理提案");
  assert.equal(await page.locator(".office-proposals").count(), 0, "拒绝后应隐藏提案面板");

  const proposed = await sendRpc(page, "propose", {
    proposals: [{ id: "x-acc", cell: "B2", value: "456", note: "更新数量" }],
  });
  assert.equal(proposed.ok, true, `XLSX 提案应成功：${proposed.error}`);
  assert.equal(proposed.result.proposals.length, 1);
  const acceptId = proposed.result.proposals[0].id;
  const savesBefore = (await saveMessages(page)).length;
  const accepted = await sendRpc(page, "proposal_decision", { action: "accept", ids: [acceptId] });
  assert.equal(accepted.ok, true, `接受应成功：${accepted.error}`);
  assert.equal(proposedOnly(accepted.result.proposals).length, 0, "接受后不应再有待处理提案");
  const saves = await saveMessages(page);
  assert.equal(saves.length, savesBefore + 1, "接受提案后应触发保存");
  const afterAccept = await sendRpc(page, "read_state", {});
  assert.ok(afterAccept.ok);
  assert.notEqual(afterAccept.result.version, before.result.version, "接受后工作簿版本应变化");
  await context.close();
});

test("PPTX 提案：替换文本、接受后保存且旧文本不再命中", async () => {
  const { context, page } = await harness.openFormat("pptx");
  const before = await sendRpc(page, "read_state", {});
  assert.equal(before.ok, true, `read_state 应成功：${before.error}`);
  const oldPhrase = "第一页：Agent 可以读取并修改幻灯片文本。";
  const proposed = await sendRpc(page, "propose", {
    proposals: [{ id: "p-acc", find: oldPhrase, replace: "第一页：已完成更新。", note: "更新" }],
  });
  assert.equal(proposed.ok, true, `PPTX 提案应成功：${proposed.error}`);
  assert.equal(proposed.result.proposals.length, 1);
  const acceptId = proposed.result.proposals[0].id;
  const savesBefore = (await saveMessages(page)).length;
  const accepted = await sendRpc(page, "proposal_decision", { action: "accept", ids: [acceptId] });
  assert.equal(accepted.ok, true, `接受应成功：${accepted.error}`);
  assert.equal(proposedOnly(accepted.result.proposals).length, 0, "接受后不应再有待处理提案");
  const saves = await saveMessages(page);
  assert.equal(saves.length, savesBefore + 1, "接受提案后应触发保存");
  const afterAccept = await sendRpc(page, "read_state", {});
  assert.ok(afterAccept.ok);
  assert.notEqual(afterAccept.result.version, before.result.version, "接受后演示文稿版本应变化");
  const oldText = await sendRpc(page, "propose", {
    proposals: [{ id: "p-old", find: oldPhrase, replace: "x" }],
  });
  assert.equal(oldText.ok, false, "旧文本已被替换，不应再命中");
  await context.close();
});

test("DOCX 顶栏添加到对话：选区锚点与菜单入口一致", async () => {
  const { context, page } = await harness.openFormat("docx");
  const title = page.getByText("Runfold Office 演示文档").first();
  const box = await title.boundingBox();
  assert.ok(box, "应能定位演示文档标题");
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(box.width - 4, 110), box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(700);
  assert.equal(await page.locator(".office-add-context").isDisabled(), false, "有选区时按钮可用");
  const dirtyBefore = await dirtyCount(page);
  await page.mouse.click(box.x + 40, box.y + box.height / 2, { button: "right" });
  await page.waitForTimeout(500);
  await clickMenuItem(page, "添加到对话");
  await page.waitForTimeout(700);
  const msgs = await contextMessages(page);
  assert.equal(msgs.length, 1, "应发送一次锚点消息");
  const anchor = msgs[0].anchor;
  assert.equal(anchor.format, "docx");
  assert.ok(anchor.paraId, "锚点应包含段 ID");
  assert.ok(anchor.quote?.includes("Runfold"), "锚点应包含摘录");
  assert.equal(await dirtyCount(page), dirtyBefore, "添加对话不应修改文档");
  await context.close();
});
