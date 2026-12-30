import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTextEdit, sliceTextLines } from "../src/tool/text-edit.ts";

function applyResultToText(text, result) {
  assert.equal(result.ok, true, result.message);
  return text.slice(0, result.start) + result.replacement + text.slice(result.end);
}

test("edit 文本匹配：CRLF 文件可用 LF oldText 多行替换且保持 CRLF", () => {
  const original = 'import A from "a";\r\nimport B from "b";\r\nexport const x = 1;\r\n';
  const result = applyTextEdit(
    original,
    'import B from "b";\nexport const x = 1;',
    'import C from "c";\nexport const y = 2;',
    "src/a.ts",
  );
  const next = applyResultToText(original, result);
  assert.equal(next, 'import A from "a";\r\nimport C from "c";\r\nexport const y = 2;\r\n');
  assert.equal(result.lineEnding, "crlf");
  assert.equal(result.startLine, 2);
  assert.equal(result.endLine, 3);
  assert.ok(result.preview.includes("2| import C"));
});

test("edit 文本匹配：oldText 不含行尾换行时不把 \\r 带进替换区间", () => {
  const original = "const a = 1;\r\nconst b = 2;\r\n";
  const result = applyTextEdit(original, "const a = 1;", "const x = 9;", "a.ts");
  assert.equal(applyResultToText(original, result), "const x = 9;\r\nconst b = 2;\r\n");
});

test("edit 文本匹配：oldText 含末尾换行时正确跨越 CRLF 并保留 BOM", () => {
  const original = "\uFEFFconst a = 1;\r\nconst b = 2;\r\n";
  const result = applyTextEdit(original, "const a = 1;\n", "const x = 9;\nconst y = 10;\n", "b.ts");
  assert.equal(applyResultToText(original, result), "\uFEFFconst x = 9;\r\nconst y = 10;\r\nconst b = 2;\r\n");
});

test("edit 文本匹配：LF 文件保持 LF，单行未指定行范围也正常", () => {
  const original = "a\nb\nc\n";
  const result = applyTextEdit(original, "b", "B", "lf.txt");
  assert.equal(applyResultToText(original, result), "a\nB\nc\n");
  assert.equal(result.lineEnding, "lf");
  assert.equal(result.startLine, 2);
  assert.equal(result.endLine, 2);
});

test("edit 文本匹配：多处匹配拒绝修改并给候选行号", () => {
  const original = "foo()\nbar()\nfoo()\n";
  const result = applyTextEdit(original, "foo()", "baz()", "m.ts");
  assert.equal(result.ok, false);
  assert.equal(result.code, "ambiguous");
  assert.equal(result.totalMatches, 2);
  assert.deepEqual(result.candidates, [
    { startLine: 1, endLine: 1 },
    { startLine: 3, endLine: 3 },
  ]);
  assert.match(result.message, /未做任何修改/);
});

test("edit 文本匹配：未找到时返回最相近片段、差异行与已生效提示", () => {
  const original = "export function alpha() {\n  return computeValue(a, b);\n}\n\nexport const other = 1;\n";
  const stale = applyTextEdit(
    original,
    "export function alpha() {\n  return computeOld(a, b);\n}",
    "export function beta() {\n  return computeValue(a, b);\n}",
    "x.ts",
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "not-found");
  assert.ok(stale.closest);
  assert.equal(stale.closest.startLine, 1);
  assert.ok(stale.closest.differences.length >= 1);
  assert.match(stale.message, /最相近的位置在第 1-/);
  assert.match(stale.message, /未做任何修改/);

  const already = applyTextEdit(
    original,
    "const missing = 0;",
    "export const other = 1;",
    "x.ts",
  );
  assert.equal(already.ok, false);
  assert.match(already.message, /可能此前已经生效/);
});

test("edit 文本匹配：oldText 为空或与 newText 相同直接拒绝", () => {
  assert.equal(applyTextEdit("abc", "", "x").code, "empty-old");
  assert.equal(applyTextEdit("abc", "a", "a").code, "no-change");
});

test("read 行窗口：末尾换行不多算行数，整文件读取不误报 truncated", () => {
  const slice = sliceTextLines("line1\nline2\nline3\n", { maxLines: 500 });
  assert.deepEqual(slice, {
    content: "line1\nline2\nline3",
    totalLines: 3,
    startLine: 1,
    endLine: 3,
    truncated: false,
    hasMore: false,
    lineEnding: "lf",
  });
});

test("read 行窗口：省略 endLine 时从 startLine 起最多读 maxLines 行", () => {
  const raw = Array.from({ length: 1000 }, (_, i) => `L${i + 1}`).join("\n") + "\n";
  const slice = sliceTextLines(raw, { startLine: 450, maxLines: 500 });
  assert.equal(slice.totalLines, 1000);
  assert.equal(slice.startLine, 450);
  assert.equal(slice.endLine, 949);
  assert.equal(slice.truncated, true);
  assert.equal(slice.hasMore, true);
  assert.equal(slice.nextStartLine, 950);
  assert.ok(slice.content.startsWith("L450\n"));
  assert.ok(slice.content.endsWith("\nL949"));
});

test("read 行窗口：显式指定行范围完整读到时不报 truncated，CRLF 内容按 LF 返回", () => {
  const raw = "a\r\nb\r\nc\r\nd\r\n";
  const slice = sliceTextLines(raw, { startLine: 2, endLine: 3, maxLines: 500 });
  assert.equal(slice.content, "b\nc");
  assert.equal(slice.totalLines, 4);
  assert.equal(slice.truncated, false);
  assert.equal(slice.hasMore, true);
  assert.equal(slice.nextStartLine, 4);
  assert.equal(slice.lineEnding, "crlf");
});

test("read 行窗口：空文件与超出末尾行范围安全返回空内容", () => {
  assert.equal(sliceTextLines("", { maxLines: 500 }).totalLines, 0);
  const past = sliceTextLines("a\nb\n", { startLine: 10, maxLines: 500 });
  assert.equal(past.content, "");
  assert.equal(past.hasMore, false);
  assert.equal(past.truncated, false);
});
