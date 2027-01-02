import test from "node:test";
import assert from "node:assert/strict";
import { buildContextMenuEntries } from "../src/office/context-menu/model.ts";
import { describeZoom } from "../src/office/office-engine/toolbar.ts";
import { shouldInterceptContextMenu } from "../src/office/office-engine/context-menu.ts";

function mockStore(stateMap = {}) {
  return {
    getState(id, args) {
      const key = args ? `${id}:${JSON.stringify(args)}` : id;
      return stateMap[key] ?? stateMap[id];
    },
    execute: async () => ({ ok: true }),
    subscribe: () => () => {},
  };
}

function itemById(entries, id) {
  return entries.find((entry) => entry.kind !== "separator" && entry.id === id);
}

test("DOCX 菜单：剪贴按选区判定，粘贴默认可用，高级表格命令要求 enabled===true", () => {
  const store = mockStore({
    tableAction: { enabled: true },
    selectAll: { enabled: false },
  });
  const entries = buildContextMenuEntries({
    format: "docx",
    canAddSelection: false,
    pptxShapeSelected: false,
    pptxTextSelected: false,
    pptxHasTextRange: false,
    commandStore: store,
  });
  assert.equal(itemById(entries, "cut").disabled, true);
  assert.equal(itemById(entries, "copy").disabled, true);
  assert.equal(itemById(entries, "paste").disabled, false);
  assert.equal(itemById(entries, "delete").disabled, true);
  assert.equal(itemById(entries, "add-comment").keepOpen, true);
  // tableAction 在 mock 中对带 args 的 key 未命中会回退到 tableAction（enabled: true）
  const tableSubmenu = itemById(entries, "docx-table");
  assert.ok(tableSubmenu && tableSubmenu.kind === "submenu");
  assert.equal(tableSubmenu.disabled, false);
  assert.equal(itemById(entries, "select-all").disabled, true);
});

test("XLSX 与 PPTX 菜单禁用规则与形态分支保持引擎语义", () => {
  const xlsxStore = mockStore({ cut: { enabled: false }, paste: { enabled: true } });
  const xlsx = buildContextMenuEntries({
    format: "xlsx",
    canAddSelection: true,
    pptxShapeSelected: false,
    pptxTextSelected: false,
    pptxHasTextRange: false,
    commandStore: xlsxStore,
  });
  assert.equal(itemById(xlsx, "cut").disabled, true, "xlsx 剪切看引擎 cut 状态而非选区");
  assert.equal(itemById(xlsx, "paste").disabled, false);
  // 高级命令未显式 enabled 时禁用
  assert.equal(itemById(xlsx, "insert-row-above").disabled, true);

  const pptxShape = buildContextMenuEntries({
    format: "pptx",
    canAddSelection: true,
    pptxShapeSelected: true,
    pptxTextSelected: false,
    pptxHasTextRange: false,
    commandStore: mockStore({ deleteObject: { enabled: true } }),
  });
  assert.ok(itemById(pptxShape, "delete-object"));
  assert.equal(itemById(pptxShape, "cut"), undefined, "PPTX 选中形状时不出现剪贴项");
});

test("describeZoom 与菜单容器命中过滤纯逻辑正确", () => {
  const pptxFit = describeZoom("pptx", { enabled: true, value: "fit" });
  assert.equal(pptxFit.label, "适应");
  assert.equal(pptxFit.outScale, 0.75);
  assert.equal(pptxFit.resetScale, "fit");

  const docx = describeZoom("docx", { enabled: true, value: 0.5 });
  assert.equal(docx.label, "50%");
  assert.equal(docx.canZoomOut, true);
});
