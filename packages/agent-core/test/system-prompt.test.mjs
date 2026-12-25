import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDefaultSystemPrompt, DEFAULT_SYSTEM_PROMPT } from "../src/system-prompt.ts";

const fixedDate = new Date(2026, 11, 25);

test("默认系统提示词包含核心章节与固定日期", () => {
  const prompt = buildDefaultSystemPrompt({ date: fixedDate });
  assert.match(prompt, /^你是嵌入 code-server 的原生编程 Agent。/);
  assert.ok(prompt.includes("工作原则："));
  assert.ok(prompt.includes("输出格式："));
  assert.ok(prompt.includes("当前日期：2026-12-25。"));
  assert.ok(!prompt.includes("运行环境："));
  assert.ok(!prompt.includes("可用技能"));
  assert.ok(!prompt.includes("MCP 工具（名称形如"));
  assert.ok(!prompt.includes("browser_*："));
  assert.ok(!prompt.includes("load_skill："));
});

test("能力开关按需注入提示词片段", () => {
  const prompt = buildDefaultSystemPrompt({
    date: fixedDate,
    environment: "  操作系统：Windows  ",
    skills: [
      { name: "windows-shell", description: "PowerShell 命令习惯" },
      { name: " ", description: "空名称被忽略" },
    ],
    promptHooks: ["遇到 shell 命令时先加载 windows-shell", "  "],
    hasMcpTools: true,
    hasBrowserTools: true,
  });

  assert.ok(prompt.includes("运行环境：\n操作系统：Windows"));
  assert.ok(prompt.includes("- load_skill：按名称加载可用技能的完整说明"));
  assert.ok(
    prompt.includes(
      "可用技能（任务匹配时先用 load_skill 加载完整正文，再按其中说明执行）：\n- windows-shell：PowerShell 命令习惯",
    ),
  );
  assert.ok(prompt.includes("强制触发要求：\n- 遇到 shell 命令时先加载 windows-shell"));
  assert.ok(!prompt.includes("空名称被忽略"));
  assert.ok(prompt.includes("MCP 工具（名称形如 mcp__服务器__工具）"));
  assert.ok(prompt.includes("browser_*：内置无头浏览器工具"));
  assert.ok(prompt.includes("浏览器使用规则："));
  assert.ok(prompt.includes("静态网页内容优先用 web_fetch"));
});

test("DEFAULT_SYSTEM_PROMPT 为默认选项下的完整提示词", () => {
  assert.equal(typeof DEFAULT_SYSTEM_PROMPT, "string");
  assert.ok(DEFAULT_SYSTEM_PROMPT.includes("工作原则："));
});
