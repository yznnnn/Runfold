import test from "node:test";
import assert from "node:assert/strict";
import {
  appendContextSegments,
  buildComposerUiState,
  textOnlySegments,
} from "../src/session/composer-segments.ts";

const fileContext = { kind: "file", path: "src/a.ts" };
const selectionContext = { kind: "selection", path: "src/a.ts", startLine: 1, endLine: 3 };

test("buildComposerUiState 计算空态、可发送与技能斜杠查询", () => {
  assert.deepEqual(buildComposerUiState([]), { empty: true, canSend: false, slashQuery: null });
  assert.deepEqual(buildComposerUiState([{ type: "text", text: "" }]), {
    empty: true,
    canSend: false,
    slashQuery: null,
  });
  assert.deepEqual(buildComposerUiState([{ type: "text", text: "   " }]), {
    empty: false,
    canSend: false,
    slashQuery: null,
  });
  assert.deepEqual(buildComposerUiState([{ type: "text", text: "你好" }]), {
    empty: false,
    canSend: true,
    slashQuery: null,
  });
  // 只有上下文 chip 也可发送
  assert.deepEqual(buildComposerUiState([{ type: "context", item: fileContext }]), {
    empty: false,
    canSend: true,
    slashQuery: null,
  });
  assert.deepEqual(buildComposerUiState([{ type: "text", text: "/web" }]), {
    empty: false,
    canSend: true,
    slashQuery: "web",
  });
  assert.equal(buildComposerUiState([{ type: "text", text: "/" }]).slashQuery, "");
  // 带参数或前后空格时不再视为斜杠命令补全
  assert.equal(buildComposerUiState([{ type: "text", text: "/web " }]).slashQuery, null);
  assert.equal(buildComposerUiState([{ type: "text", text: " /web" }]).slashQuery, null);
  // 上下文 chip 会把文本切成多段，斜杠查询只匹配拼接后的纯文本
  assert.equal(
    buildComposerUiState([
      { type: "text", text: "/we" },
      { type: "context", item: fileContext },
      { type: "text", text: "b" },
    ]).slashQuery,
    "web",
  );
});

test("appendContextSegments 追加引用并整理空白", () => {
  assert.deepEqual(appendContextSegments([], fileContext), [
    { type: "context", item: fileContext },
    { type: "text", text: " " },
  ]);

  assert.deepEqual(appendContextSegments([{ type: "text", text: "看看" }], fileContext), [
    { type: "text", text: "看看" },
    { type: "text", text: " " },
    { type: "context", item: fileContext },
    { type: "text", text: " " },
  ]);

  // 已有空白时不额外补空格，并裁掉多余的尾部空白与换行
  assert.deepEqual(
    appendContextSegments([{ type: "text", text: "看看 \n\n" }], fileContext),
    [
      { type: "text", text: "看看" },
      { type: "text", text: " " },
      { type: "context", item: fileContext },
      { type: "text", text: " " },
    ],
  );

  // 末尾是纯空白段时整段丢弃
  assert.deepEqual(
    appendContextSegments(
      [
        { type: "text", text: "看看" },
        { type: "context", item: selectionContext },
        { type: "text", text: "   " },
      ],
      fileContext,
    ),
    [
      { type: "text", text: "看看" },
      { type: "context", item: selectionContext },
      { type: "context", item: fileContext },
      { type: "text", text: " " },
    ],
  );
});

test("appendContextSegments 对重复引用返回 null", () => {
  const current = [
    { type: "text", text: "看看" },
    { type: "context", item: fileContext },
    { type: "context", item: selectionContext },
  ];
  assert.equal(appendContextSegments(current, { kind: "file", path: "src/a.ts" }), null);
  assert.equal(
    appendContextSegments(current, {
      kind: "selection",
      path: "src/a.ts",
      startLine: 1,
      endLine: 3,
    }),
    null,
  );
  // 行范围不同的选区视为新的引用
  assert.notEqual(
    appendContextSegments(current, {
      kind: "selection",
      path: "src/a.ts",
      startLine: 1,
      endLine: 4,
    }),
    null,
  );
});

test("textOnlySegments 只保留文本分段", () => {
  assert.deepEqual(
    textOnlySegments([
      { type: "context", item: fileContext },
      { type: "text", text: "保留" },
      { type: "context", item: selectionContext },
    ]),
    [{ type: "text", text: "保留" }],
  );
});
