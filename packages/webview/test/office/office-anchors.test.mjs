import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractDocxAnchor,
  extractPptxAnchor,
  extractSelectionAnchor,
  extractXlsxAnchor,
  findPptxShape,
  findPptxShapeByName,
} from "../../src/office/office-anchors.ts";

test("DOCX 同段选区优先用 before 长度定位，避免重复文本命中错误偏移", async () => {
  const api = {
    async readSelectionInfo() {
      return {
        paraId: "body:p1",
        selectedText: "foo",
        paragraphText: "foo foo bar",
        before: "foo ",
        after: " bar",
      };
    },
    async readParagraphs() {
      return {
        ok: true,
        paragraphs: [{ paraId: "body:p1", story: "body", text: "foo foo bar" }],
      };
    },
  };
  const { anchor } = await extractDocxAnchor(api, {
    hasSelection: true,
    startParagraphIndex: 0,
    endParagraphIndex: 0,
  });
  assert.ok(anchor);
  assert.equal(anchor.format, "docx");
  assert.equal(anchor.paraId, "body:p1");
  assert.equal(anchor.story, "body");
  assert.equal(anchor.paragraph, 1);
  assert.equal(anchor.paragraphEnd, undefined);
  assert.equal(anchor.charStart, 4, "应指向第二处 foo 而非第一处");
  assert.equal(anchor.charEnd, 7);
  assert.equal(anchor.quote, "foo");
});

test("DOCX 跨段选区记录结束段、结束偏移与摘录", async () => {
  const api = {
    async readSelectionInfo() {
      return {
        paraId: "body:p1",
        selectedText: "first line\nsecond line",
        paragraphText: "xxfirst line",
        before: "xx",
        after: "",
      };
    },
    async readParagraphs() {
      return {
        ok: true,
        paragraphs: [
          { paraId: "body:p1", story: "body", text: "xxfirst line" },
          { paraId: "body:p2", story: "body", text: "second line tail" },
          { paraId: "body:p3", story: "body", text: "third" },
        ],
      };
    },
  };
  const { anchor } = await extractDocxAnchor(api, {
    hasSelection: true,
    startParagraphIndex: 0,
    endParagraphIndex: 1,
  });
  assert.ok(anchor);
  assert.equal(anchor.paraId, "body:p1");
  assert.equal(anchor.endParaId, "body:p2");
  assert.equal(anchor.paragraph, 1);
  assert.equal(anchor.paragraphEnd, 2);
  assert.equal(anchor.charStart, 2);
  assert.equal(anchor.charEnd, 11);
  assert.match(anchor.quote, /^first line\s+second line$/);
});

test("DOCX 无选区/读取段落失败时仍能安全返回", async () => {
  const empty = await extractDocxAnchor({ async readSelectionInfo() { return null; } }, null);
  assert.equal(empty.anchor, null);
  assert.ok(empty.emptyMessage);
  const partial = await extractDocxAnchor(
    {
      async readSelectionInfo() {
        return {
          paraId: "body:p9",
          selectedText: "abc",
          paragraphText: "zzabc",
          before: "zz",
          after: "",
        };
      },
      async readParagraphs() {
        throw new Error("boom");
      },
    },
    null,
  );
  assert.ok(partial.anchor);
  assert.equal(partial.anchor.paraId, "body:p9");
  assert.equal(partial.anchor.charStart, 2);
  assert.equal(partial.anchor.charEnd, 5);
});

test("XLSX 锚点解析工作表名称并处理缺省目录", async () => {
  const api = {
    async readCells() {
      return { sheets: [{ sheetId: "s1", name: "数据" }] };
    },
  };
  const selection = { format: "xlsx", sheetIndex: 0, sheetId: "s1", range: "B2:C3" };
  const resolved = await extractXlsxAnchor(api, selection);
  assert.deepEqual(resolved.anchor, { format: "xlsx", sheet: "数据", range: "B2:C3" });

  const fallback = await extractXlsxAnchor(
    { async readCells() { throw new Error("boom"); } },
    { format: "xlsx", sheetIndex: 1, sheetId: "missing", range: "A1" },
  );
  assert.deepEqual(fallback.anchor, { format: "xlsx", sheet: "Sheet2", range: "A1" });

  const missing = await extractXlsxAnchor(api, null);
  assert.equal(missing.anchor, null);
  assert.ok(missing.emptyMessage);
});

test("PPTX 锚点提取形状名、文本摘录与跨页字段", async () => {
  const api = {
    async handleAsync() {
      return {
        async readContent() {
          return {
            ok: true,
            slides: [
              {
                id: "slide-1",
                shapes: [{ id: "sh1", name: "标题 1" }],
              },
            ],
            stories: [
              {
                slideId: "slide-1",
                shapeId: "sh1",
                storyId: "story-1",
                text: "第一页：Agent 可以读取并修改幻灯片文本。",
              },
            ],
          };
        },
      };
    },
  };
  const selection = {
    format: "pptx",
    slide: 1,
    slideId: "slide-1",
    shapeId: "sh1",
    target: "text",
    storyId: "story-1",
    anchor: 4,
    focus: 9,
  };
  const { anchor } = await extractPptxAnchor(api, selection);
  assert.ok(anchor);
  assert.equal(anchor.format, "pptx");
  assert.equal(anchor.slide, 1);
  assert.equal(anchor.target, "text");
  assert.equal(anchor.shapeName, "标题 1");
  assert.equal(anchor.quote, "Agent");
  const shapeAnchor = await extractPptxAnchor(api, {
    format: "pptx",
    slide: 1,
    slideId: "slide-1",
    shapeId: "sh1",
    target: "shape",
  });
  assert.equal(shapeAnchor.anchor?.target, "shape");
  assert.equal(shapeAnchor.anchor?.quote, undefined);
  assert.equal(shapeAnchor.anchor?.shapeName, "标题 1");
});

test("PPTX 形状树查找与统一入口分发", async () => {
  const tree = [
    {
      id: "group",
      name: "组合",
      children: [{ id: "inner", title: "内部标题" }],
    },
  ];
  assert.equal(findPptxShape(tree, "inner")?.title, "内部标题");
  assert.equal(findPptxShapeByName(tree, "内部标题")?.id, "inner");
  assert.equal(findPptxShape(tree, "none"), undefined);
  const routed = await extractSelectionAnchor({
    format: "xlsx",
    api: { async readCells() { return { sheets: [{ sheetId: "s1", name: "表1" }] }; } },
    docxSelection: null,
    activeSelection: { format: "xlsx", sheetIndex: 0, sheetId: "s1", range: "A1" },
  });
  assert.deepEqual(routed.anchor, { format: "xlsx", sheet: "表1", range: "A1" });
});
