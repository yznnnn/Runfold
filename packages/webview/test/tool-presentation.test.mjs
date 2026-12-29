import test from "node:test";
import assert from "node:assert/strict";
import {
  buildToolCommand,
  formatToolArgsDetail,
  previewToolResult,
  toolErrorLineIndexes,
} from "../src/tools.ts";

test("buildToolCommand 将基础参数序列化为 CLI flags", () => {
  const command = buildToolCommand(
    JSON.stringify({ glob: "**/*.{ts,tsx}", path: "packages/vscode-extension/src", maxResults: 200 }),
  );
  assert.deepEqual(command.tokens, [
    { kind: "flag", text: "--glob" },
    { kind: "value", text: '"**/*.{ts,tsx}"' },
    { kind: "flag", text: "--path" },
    { kind: "value", text: "packages/vscode-extension/src" },
    { kind: "flag", text: "--maxResults" },
    { kind: "value", text: "200" },
  ]);
  assert.equal(command.shortened, false);
});

test("buildToolCommand 对含空格字符串加引号并保留布尔值", () => {
  const command = buildToolCommand(
    JSON.stringify({ command: "pnpm test", timeoutSec: 30, background: false }),
  );
  assert.deepEqual(command.tokens, [
    { kind: "flag", text: "--command" },
    { kind: "value", text: '"pnpm test"' },
    { kind: "flag", text: "--timeoutSec" },
    { kind: "value", text: "30" },
    { kind: "flag", text: "--background" },
    { kind: "value", text: "false" },
  ]);
  assert.equal(command.shortened, false);
});

test("buildToolCommand 降级多行文本、超长文本与复杂结构", () => {
  const content = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`).join("\n");
  const longText = "x".repeat(120);
  const items = Array.from({ length: 30 }, (_, index) => `item-${index}`);
  const command = buildToolCommand(
    JSON.stringify({ content, note: longText, items, meta: { a: 1 }, path: "a.ts" }),
  );
  assert.deepEqual(command.tokens, [
    { kind: "flag", text: "--content" },
    { kind: "short", text: "<24 行>" },
    { kind: "flag", text: "--note" },
    { kind: "short", text: "<120 字符>" },
    { kind: "flag", text: "--items" },
    { kind: "short", text: "<30 项>" },
    { kind: "flag", text: "--meta" },
    { kind: "value", text: '{"a":1}' },
    { kind: "flag", text: "--path" },
    { kind: "value", text: "a.ts" },
  ]);
  assert.equal(command.shortened, true);
});

test("buildToolCommand 处理空参数、非对象 JSON 与未闭合参数", () => {
  assert.deepEqual(buildToolCommand("{}"), {
    tokens: [],
    shortened: false,
  });
  assert.deepEqual(buildToolCommand('["a","b"]'), {
    tokens: [
      { kind: "flag", text: "--args" },
      { kind: "value", text: '["a","b"]' },
    ],
    shortened: false,
  });
  const partial = buildToolCommand('{"path": "src');
  assert.deepEqual(partial.tokens, [
    { kind: "flag", text: "--args" },
    { kind: "value", text: '{"path": "src' },
  ]);
  assert.equal(partial.shortened, false);
});

test("previewToolResult 短结果不截断", () => {
  assert.deepEqual(previewToolResult("a\nb"), {
    lines: ["a", "b"],
    truncated: false,
    hiddenLineCount: 0,
    hiddenCharCount: 0,
  });
});

test("previewToolResult 按 20 行上限截断并统计隐藏行数", () => {
  const result = Array.from({ length: 25 }, (_, index) => `line ${index + 1}`).join("\n");
  const preview = previewToolResult(result);
  assert.equal(preview.truncated, true);
  assert.equal(preview.lines.length, 20);
  assert.equal(preview.lines[19], "line 20");
  assert.equal(preview.hiddenLineCount, 5);
  assert.ok(preview.hiddenCharCount > 0);
});

test("previewToolResult 单行超长结果按字符上限截断", () => {
  const preview = previewToolResult("y".repeat(4500));
  assert.equal(preview.truncated, true);
  assert.equal(preview.lines.length, 1);
  assert.equal(preview.lines[0].length, 4000);
  assert.equal(preview.hiddenLineCount, 0);
  assert.equal(preview.hiddenCharCount, 500);
});

test("toolErrorLineIndexes 高亮错误关键字行，否则回退首个非空行", () => {
  assert.deepEqual(toolErrorLineIndexes(["ok", "AssertionError: expected x", "done"]), [1]);
  assert.deepEqual(toolErrorLineIndexes(["", "第一行", "第二行"]), [1]);
  assert.deepEqual(toolErrorLineIndexes(["   ", ""]), []);
});

test("formatToolArgsDetail 美化 JSON 并在无法解析时回退原文", () => {
  assert.equal(formatToolArgsDetail('{"path":"a.ts","n":1}'), '{\n  "path": "a.ts",\n  "n": 1\n}');
  assert.equal(formatToolArgsDetail(""), "（无参数）");
  assert.equal(formatToolArgsDetail('{"path": "a'), '{"path": "a');
});
