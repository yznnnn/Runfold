import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { searchWorkspaceFiles, snippetAroundMatch } from "../src/host/search.ts";

test("长行片段截断以匹配点为中心，匹配点在 240 字符之后也可见", () => {
  const line = `${"const placeholder = 0;\n".replace("\n", " ").repeat(30)}TARGET_SYMBOL();${" // tail".repeat(20)}`;
  const matchIndex = line.indexOf("TARGET_SYMBOL");
  assert.ok(matchIndex > 300);
  const snippet = snippetAroundMatch(line, matchIndex);
  assert.ok(snippet.includes("TARGET_SYMBOL()"));
  assert.ok(snippet.length <= 250, `片段过长：${snippet.length}`);
  assert.ok(snippet.startsWith("…"));
});

test("searchWorkspaceFiles 对 CRLF 与长行内容返回包含匹配点的文本", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-search-"));
  try {
    const longLine = `${"a".repeat(500)}NeedleHere${"b".repeat(200)}\r\n`;
    await fs.writeFile(path.join(tmpDir, "sample.ts"), `first\r\n${longLine}last\r\n`, "utf8");
    const result = await searchWorkspaceFiles(tmpDir, { pattern: "NeedleHere", glob: "*.ts" });
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0].line, 2);
    assert.ok(result.matches[0].text.includes("NeedleHere"));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
