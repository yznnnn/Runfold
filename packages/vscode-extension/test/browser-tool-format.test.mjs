import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actionDoneMessage,
  dialogNotice,
  formatSnapshot,
  formatTabs,
  requiredString,
  truncate,
  validateRefFormat,
} from "../src/tools/browser/format.ts";

test("truncate 保留短文本，超长时截断并追加省略号", () => {
  assert.equal(truncate("abc", 3), "abc");
  assert.equal(truncate("abcd", 3), "abc…");
});

test("requiredString 校验非空字符串并裁剪空白", () => {
  assert.equal(requiredString({ url: "  https://example.test  " }, "url"), "https://example.test");
  assert.throws(() => requiredString({}, "url"), /参数 url 必须是非空字符串/);
  assert.throws(() => requiredString({ url: "   " }, "url"), /参数 url 必须是非空字符串/);
  assert.throws(() => requiredString({ url: 123 }, "url"), /参数 url 必须是非空字符串/);
});

test("validateRefFormat 仅接受 eN 形式", () => {
  assert.equal(validateRefFormat("e1"), "e1");
  assert.equal(validateRefFormat("e42"), "e42");
  assert.throws(
    () => validateRefFormat("x1"),
    /ref 格式无效：x1。请使用 browser_snapshot 返回的 eN 形式。/,
  );
  assert.throws(() => validateRefFormat("E1"), /ref 格式无效/);
  assert.throws(() => validateRefFormat("e"), /ref 格式无效/);
});

test("formatSnapshot 输出页面信息与结构文本，缺失字段使用兜底文案", () => {
  const text = formatSnapshot({
    url: "https://example.test",
    title: "示例",
    refs: [{ ref: "e1", label: "按钮" }],
    text: "页面结构",
  });
  assert.equal(
    text,
    [
      "页面：https://example.test",
      "标题：示例",
      "可交互元素：1 个",
      "页面结构：",
      "页面结构",
    ].join("\n"),
  );

  const empty = formatSnapshot({ url: "", title: "", refs: [], text: "空" });
  assert.match(empty, /页面：\(空白页\)/);
  assert.match(empty, /标题：\(无标题\)/);
  assert.match(empty, /可交互元素：0 个/);
});

test("actionDoneMessage 附加当前页面并提示重新获取 ref", () => {
  assert.equal(
    actionDoneMessage("已点击元素 e1", "https://example.test"),
    "已点击元素 e1。当前页面：https://example.test。页面结构可能已变化，继续操作元素前请重新调用 browser_snapshot 获取最新 ref。",
  );
  assert.match(actionDoneMessage("已返回上一页", ""), /当前页面：\(空白页\)/);
});

test("formatTabs 标记当前标签页并处理空标题与空地址", () => {
  const text = formatTabs([
    { index: 1, title: "首页", url: "https://example.test", active: false },
    { index: 2, title: "", url: "", active: true },
  ]);
  assert.equal(
    text,
    [
      "标签页（共 2 个，当前第 2 个）：",
      "1. 首页 - https://example.test",
      "2. (无标题) - about:blank [当前]",
    ].join("\n"),
  );
});

test("dialogNotice 无待处理对话框返回空串，有时给出提示与截断", () => {
  assert.equal(dialogNotice({ getPendingDialogInfo: () => undefined }), "");

  const notice = dialogNotice({
    getPendingDialogInfo: () => ({ type: "alert", message: "确认操作" }),
  });
  assert.match(notice, /^\n注意：页面弹出了 alert 对话框：「确认操作」/);
  assert.match(notice, /browser_handle_dialog/);
  assert.match(notice, /处理前不要继续其他页面操作/);

  const longNotice = dialogNotice({
    getPendingDialogInfo: () => ({ type: "prompt", message: "长".repeat(200) }),
  });
  assert.match(longNotice, /…」/);
  assert.ok(!longNotice.includes("长".repeat(200)));
});
