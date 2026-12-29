import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDefaultSystemPrompt, DEFAULT_SYSTEM_PROMPT } from "../src/system-prompt.ts";

const fixedDate = new Date(2026, 11, 25);

test("默认系统提示词只保留与具体工具无关的骨架", () => {
  const prompt = buildDefaultSystemPrompt({ date: fixedDate });
  assert.match(prompt, /^你是嵌入 code-server 的原生编程 Agent。/);
  assert.ok(prompt.includes("工作原则："));
  assert.ok(prompt.includes("输出格式："));
  assert.ok(prompt.includes("优先简洁、结构化表达"));
  assert.ok(prompt.includes("不要为了配图而强行画图"));
  assert.ok(prompt.includes("当前日期：2026-12-25。"));
  assert.ok(!prompt.includes("通过以下工具完成任务"));
  assert.ok(!prompt.includes("运行环境："));
  for (const keyword of [
    "read_file",
    "search_files",
    "write_file",
    "edit_file",
    "run_command",
    "ask_user",
    "web_search",
    "web_fetch",
    "load_skill",
    "browser_",
    "MCP",
  ]) {
    assert.ok(!prompt.includes(keyword), `内核骨架不应出现 ${keyword}`);
  }
});

test("能力片段按工具清单、规则、补充段落、环境顺序注入", () => {
  const capabilities = [
    {
      id: "core",
      tools: [],
      prompt: {
        toolLines: ["- read_file：读取文件", "- ask_user：向用户提问"],
        rules: ["核心工具使用原则：\n- 先读后改"],
      },
    },
    {
      id: "web",
      tools: [],
      prompt: {
        toolLines: ["- web_search：搜索"],
        rules: ["联网搜索原则：\n- 引用来源"],
      },
    },
    {
      id: "skills",
      tools: [],
      prompt: {
        toolLines: ["- load_skill：加载技能"],
        sections: ["可用技能：\n- demo：示例"],
      },
    },
  ];
  const prompt = buildDefaultSystemPrompt({
    date: fixedDate,
    environment: "  操作系统：Windows  ",
    capabilities,
  });
  const indexOf = (text) => prompt.indexOf(text);

  assert.ok(prompt.includes("通过以下工具完成任务：\n\n- read_file：读取文件"));
  assert.ok(prompt.includes("运行环境：\n操作系统：Windows"));
  assert.ok(prompt.endsWith("当前日期：2026-12-25。"));

  assert.ok(indexOf("- ask_user：向用户提问") < indexOf("工作原则："));
  assert.ok(indexOf("工作原则：") < indexOf("核心工具使用原则："));
  assert.ok(indexOf("核心工具使用原则：") < indexOf("联网搜索原则："));
  assert.ok(indexOf("联网搜索原则：") < indexOf("输出格式："));
  assert.ok(indexOf("输出格式：") < indexOf("可用技能："));
  assert.ok(indexOf("可用技能：") < indexOf("运行环境："));
});

test("DEFAULT_SYSTEM_PROMPT 为默认选项下的骨架提示词", () => {
  assert.equal(typeof DEFAULT_SYSTEM_PROMPT, "string");
  assert.ok(DEFAULT_SYSTEM_PROMPT.includes("工作原则："));
  assert.ok(!DEFAULT_SYSTEM_PROMPT.includes("read_file"));
});
