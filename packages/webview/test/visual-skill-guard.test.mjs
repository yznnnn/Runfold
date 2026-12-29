import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_VISUAL_LANGUAGES } from "../src/visual/renderers/index.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const skillDir = path.join(repoRoot, "packages/vscode-extension/skills/visual");

function listMarkdownFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listMarkdownFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(full);
  }
  return files;
}

test("visual Skill 中声明的全部 runfoldViz-* 标签均由前端渲染器实现", () => {
  const files = listMarkdownFiles(skillDir);
  assert.ok(files.some((file) => path.basename(file) === "SKILL.md"), "应包含 SKILL.md");
  const documented = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/\brunfoldViz-[a-z0-9][a-z0-9-]*/gi)) {
      documented.add(match[0].toLowerCase());
    }
  }
  const implemented = new Set(BUILTIN_VISUAL_LANGUAGES.map((language) => language.toLowerCase()));
  assert.deepEqual(
    [...documented].sort(),
    [...implemented].sort(),
    "Skill 文档中的标签应与前端注册表保持一致",
  );
});

test("visual Skill 的触发提示包含主动用图原则，同时约束不要强行配图", () => {
  const skill = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
  assert.ok(skill.includes("一图胜千言"));
  assert.ok(skill.includes("不要为了画图而强行配图"));
  assert.ok(skill.includes("不要用大段文字复述图中已有内容"));
});
