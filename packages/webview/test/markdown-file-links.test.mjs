import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fileReferenceHref,
  parseFileReference,
  parseInlineFileReference,
} from "../src/markdown/file-links.ts";

test("parseFileReference 识别工作区相对路径与行号后缀", () => {
  assert.deepEqual(parseFileReference("src/app.ts"), { kind: "file", path: "src/app.ts" });
  assert.deepEqual(parseFileReference("./src/app.ts"), { kind: "file", path: "src/app.ts" });
  assert.deepEqual(parseFileReference("src\\app.ts"), { kind: "file", path: "src/app.ts" });

  assert.deepEqual(parseFileReference("src/app.ts:13-15"), {
    kind: "selection",
    path: "src/app.ts",
    startLine: 13,
    endLine: 15,
  });
  assert.deepEqual(parseFileReference("src/app.ts#L13-L15"), {
    kind: "selection",
    path: "src/app.ts",
    startLine: 13,
    endLine: 15,
  });
  assert.deepEqual(parseFileReference("src/app.ts#L7"), {
    kind: "selection",
    path: "src/app.ts",
    startLine: 7,
    endLine: 7,
  });
  assert.deepEqual(parseFileReference("src/app.ts:0-3"), {
    kind: "selection",
    path: "src/app.ts",
    startLine: 1,
    endLine: 3,
  });
  // URL 编码路径先解码再校验
  assert.deepEqual(parseFileReference("src/a%2Db/app.ts"), {
    kind: "file",
    path: "src/a-b/app.ts",
  });
});

test("parseFileReference 拒绝 URL、绝对路径、目录穿越与未知扩展名", () => {
  assert.equal(parseFileReference("https://example.test/app.ts"), null);
  assert.equal(parseFileReference("mailto:a@b.c"), null);
  assert.equal(parseFileReference("//host/app.ts"), null);
  assert.equal(parseFileReference("/etc/hosts"), null);
  assert.equal(parseFileReference("C:/src/app.ts"), null);
  assert.equal(parseFileReference("../secret.txt"), null);
  assert.equal(parseFileReference("src/../app.ts"), null);
  assert.equal(parseFileReference("src//app.ts"), null);
  assert.equal(parseFileReference("src/readme.unknown"), null);
  assert.equal(parseFileReference("Makefile"), null);
  assert.equal(parseFileReference("src/app"), null);
  assert.equal(parseFileReference(""), null);
});

test("parseFileReference 排除常见对象成员访问但保留 .log 文件", () => {
  assert.equal(parseFileReference("console.log"), null);
  assert.equal(parseFileReference("res.json"), null);
  assert.equal(parseFileReference("req.ts"), null);
  assert.deepEqual(parseFileReference("console.logs.log"), { kind: "file", path: "console.logs.log" });
  assert.deepEqual(parseFileReference("logs/app.log"), { kind: "file", path: "logs/app.log" });
  // 目录形式时不再当作成员访问
  assert.deepEqual(parseFileReference("src/console.log"), { kind: "file", path: "src/console.log" });
});

test("行内代码自动链接只接受显式路径，裸文件名不生成链接", () => {
  assert.equal(parseInlineFileReference("agent.ts"), null);
  assert.equal(parseInlineFileReference("storage-modes.md"), null);
  assert.equal(parseInlineFileReference("package.json"), null);
  assert.equal(parseInlineFileReference("agent.ts:13-15"), null);
  assert.equal(parseInlineFileReference("console.log"), null);
  assert.equal(parseInlineFileReference("https://example.test/app.ts"), null);

  assert.deepEqual(parseInlineFileReference("src/app.ts"), { kind: "file", path: "src/app.ts" });
  assert.deepEqual(parseInlineFileReference("./package.json"), {
    kind: "file",
    path: "package.json",
  });
  assert.deepEqual(parseInlineFileReference("src/app.ts:13-15"), {
    kind: "selection",
    path: "src/app.ts",
    startLine: 13,
    endLine: 15,
  });
  assert.deepEqual(parseInlineFileReference("src/app.ts#L7"), {
    kind: "selection",
    path: "src/app.ts",
    startLine: 7,
    endLine: 7,
  });
});

test("fileReferenceHref 编码路径分段并生成行号锚点", () => {
  assert.equal(fileReferenceHref({ kind: "file", path: "src/my dir/app.ts" }), "src/my%20dir/app.ts");
  assert.equal(
    fileReferenceHref({ kind: "selection", path: "src/app.ts", startLine: 5, endLine: 5 }),
    "src/app.ts#L5",
  );
  assert.equal(
    fileReferenceHref({ kind: "selection", path: "src/app.ts", startLine: 5, endLine: 9 }),
    "src/app.ts#L5-L9",
  );
});
