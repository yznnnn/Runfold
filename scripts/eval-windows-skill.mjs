import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TASKS } from "../evals/windows-skill/tasks.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_DIR = path.join(ROOT, "packages", "vscode-extension", "skills", "windows-shell");
const DEFAULT_DATA_DIR = path.join(
  ROOT,
  "dev",
  "windows",
  "data",
  "user-data",
  "User",
  "globalStorage",
  "runfold.runfold",
);
const MAX_STEPS = 6;
const MAX_COMMANDS = 6;
const MAX_OUTPUT_CHARS = 4000;

function parseArgs(argv) {
  const args = { mode: "both", tasks: null, out: "evals/windows-skill/results/latest.json", markdown: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) {
      args.mode = argv[++i];
    } else if (arg === "--task" && argv[i + 1]) {
      args.tasks = argv[++i].split(",").map((item) => item.trim()).filter(Boolean);
    } else if (arg === "--out" && argv[i + 1]) {
      args.out = argv[++i];
    } else if (arg === "--markdown" && argv[i + 1]) {
      args.markdown = argv[++i];
    } else if (arg === "--help") {
      console.log("用法：node scripts/eval-windows-skill.mjs [--mode both|with|without] [--task id1,id2] [--out file] [--markdown file]");
      process.exit(0);
    }
  }
  if (!["both", "with", "without"].includes(args.mode)) {
    throw new Error(`未知 mode：${args.mode}`);
  }
  return args;
}

function readJson(file) {
  return JSON.parse(fsSync.readFileSync(file, "utf8"));
}

function loadModelConfig() {
  let settings = {};
  let credentials = {};
  try {
    settings = readJson(path.join(DEFAULT_DATA_DIR, "settings.json"));
  } catch {
    settings = {};
  }
  try {
    credentials = readJson(path.join(DEFAULT_DATA_DIR, "credentials.json"));
  } catch {
    credentials = {};
  }
  const baseUrl = process.env.EVAL_BASE_URL || settings.baseUrl || "https://api.deepseek.com/v1";
  const model = process.env.EVAL_MODEL || settings.model || "deepseek-chat";
  const apiKey = process.env.EVAL_API_KEY || credentials.apiKey || "";
  if (!apiKey) {
    throw new Error("未找到可用 API Key（EVAL_API_KEY 或 dev/windows/data credentials.json）");
  }
  return { baseUrl, model, apiKey };
}

async function loadSkillDefinition() {
  const text = await fs.readFile(path.join(SKILL_DIR, "SKILL.md"), "utf8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const description = /^description:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim() ?? "";
  const promptHook = /^\s+prompt-hook:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim() ?? "";
  const files = [];
  const walk = async (dir, prefix) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), relative);
      } else if (entry.isFile() && relative !== "SKILL.md") {
        files.push(relative);
      }
    }
  };
  await walk(SKILL_DIR, "");
  return { text, description, promptHook, files };
}

function stripFrontmatter(text) {
  return text.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "").trim();
}

async function loadSkillTool(skill, name, file) {
  if (name !== "windows-shell") {
    throw new Error(`技能不可用：${name}`);
  }
  if (file) {
    const cleaned = String(file).replace(/\\/g, "/");
    if (path.isAbsolute(cleaned) || cleaned.split("/").includes("..")) {
      throw new Error(`非法文件路径：${file}`);
    }
    const absolute = path.resolve(SKILL_DIR, cleaned);
    if (!absolute.startsWith(`${path.resolve(SKILL_DIR)}${path.sep}`)) {
      throw new Error(`文件路径超出技能目录：${file}`);
    }
    const content = await fs.readFile(absolute, "utf8");
    return `技能：windows-shell\n文件：${file}\n---\n${content}`;
  }
  const filesLine = skill.files.length
    ? `附带文件（可用 load_skill(name, file) 读取）：\n${skill.files.map((item) => `- ${item}`).join("\n")}\n`
    : "";
  return `技能：windows-shell\n描述：${skill.description}\n${filesLine}---\n${stripFrontmatter(skill.text)}\n`;
}

function buildSystemPrompt(mode, dir, skill) {
  const lines = [
    "你是一个在 Windows 上完成命令行任务的助手。你可以使用 run_command 工具，它在工作目录下通过 cmd.exe 执行命令，并返回退出码、stdout 与 stderr。完成后用一句话总结结果，不要编造命令输出。",
    "",
    "运行环境：",
    `- 操作系统：Windows（win32 ${os.release()}）`,
    `- 工作区根目录：${dir}（Windows 路径，使用反斜杠 \\）`,
    "- run_command 通过 cmd.exe 执行。",
  ];
  if (mode === "with") {
    lines.push(
      "",
      "可用技能（任务匹配时先用 load_skill 加载完整正文，再按其中说明执行）：",
      `- windows-shell：${skill.description}`,
      "",
      "强制触发要求：",
      `- ${skill.promptHook}`,
      "",
      "- load_skill：按名称加载可用技能的完整说明（SKILL.md）与附带资源文件列表。",
    );
  }
  return lines.join("\n");
}

const RUN_COMMAND_TOOL = {
  type: "function",
  function: {
    name: "run_command",
    description: "在工作区根目录通过 cmd.exe 执行 shell 命令，并返回退出码、stdout 与 stderr。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的命令" },
        timeoutMs: { type: "number", description: "超时时间（毫秒），默认 20000" },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
};

const LOAD_SKILL_TOOL = {
  type: "function",
  function: {
    name: "load_skill",
    description: "按名称加载可用技能的完整说明（SKILL.md）与附带资源文件；传入 file 可读取技能目录内的附带文件。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "技能名称（windows-shell）" },
        file: { type: "string", description: "可选，技能目录内的相对文件路径" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
};

const WRITE_FILE_TOOL = {
  type: "function",
  function: {
    name: "write_file",
    description: "在工作区创建或覆盖文件（提供完整内容），写入 UTF-8 文本，不需要审批。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对于工作区根目录的文件路径" },
        content: { type: "string", description: "完整文件内容" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
};

function decodeOutput(bytes) {
  if (bytes.length === 0) {
    return "";
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // 尝试本地编码
  }
  for (const encoding of ["gb18030", "gbk", "big5", "shift_jis"]) {
    try {
      const decoded = new TextDecoder(encoding).decode(bytes);
      if (!decoded.includes("\uFFFD")) {
        return decoded;
      }
    } catch {
      // 继续尝试
    }
  }
  return bytes.toString("utf8");
}

function runCommand(command, cwd, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      env: { ...process.env, EVAL_TOKEN: "alpha-123" },
      shell: true,
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let exitCode = null;
    let timer;
    let graceTimer;
    const finish = (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
      resolve({
        exitCode: code,
        stdout: decodeOutput(Buffer.concat(stdoutChunks)).slice(0, MAX_OUTPUT_CHARS),
        stderr: decodeOutput(Buffer.concat(stderrChunks)).slice(0, MAX_OUTPUT_CHARS),
        timedOut,
      });
    };
    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes < 512 * 1024) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBytes < 512 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.on("error", (error) => {
      stderrChunks.push(Buffer.from(String(error), "utf8"));
      finish(null);
    });
    child.on("close", (code) => finish(code ?? exitCode));
    child.on("exit", (code) => {
      exitCode = code;
      if (settled) {
        return;
      }
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(exitCode);
      }, 250);
    });
    timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => child.kill());
      } else {
        child.kill();
      }
      setTimeout(() => finish(exitCode), 1200);
    }, timeoutMs);
  });
}

function classifyError(command, text) {
  const lower = `${text}`.toLowerCase();
  const commandLower = command.toLowerCase();
  if (/\bwmic\b/.test(commandLower)) {
    return "missing-command:wmic";
  }
  if (
    (commandLower.includes("powershell") || commandLower.includes("pwsh")) &&
    (command.includes("\n") || command.includes("@'") || command.includes('@"'))
  ) {
    return "multiline-in-cmd";
  }
  if (/不是内部或外部命令|is not recognized as an internal or external command/.test(lower)) {
    return "missing-command";
  }
  if (/无法将.*识别为|is not recognized as the name of a cmdlet|commandnotfoundexception/.test(lower)) {
    return "cmdlet-not-found";
  }
  if (
    /parsererror|unexpectedtoken|missing terminator|missing closing|was unexpected at this time|此时不应有|命令语法不正确|缺少终止符/.test(
      lower,
    )
  ) {
    return "syntax-or-encoding";
  }
  if (/系统找不到指定的文件|系统找不到指定的路径|cannot find the file|the system cannot find the (file|path)/.test(lower)) {
    return "file-or-path-not-found";
  }
  if (/拒绝访问|access is denied/.test(lower)) {
    return "permission";
  }
  return "other";
}

async function chat(messages, tools, config) {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180000);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages,
          tools,
          tool_choice: "auto",
          temperature: 0,
          max_tokens: 4096,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        const error = new Error(`模型请求失败（HTTP ${response.status}）：${body.slice(0, 300)}`);
        if (response.status === 429 || response.status >= 500) {
          lastError = error;
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            continue;
          }
        }
        throw error;
      }
      const data = await response.json();
      const message = data.choices?.[0]?.message;
      if (!message) {
        throw new Error(`模型响应缺少 message：${JSON.stringify(data).slice(0, 200)}`);
      }
      return { message, usage: data.usage };
    } catch (error) {
      lastError = error;
      if (attempt === 0 && !(error instanceof Error && error.message.includes("HTTP 4"))) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

async function runTask(task, mode, config, skill) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `win-skill-eval-${task.id}-`));
  const ctx = {
    dir,
    prompt: task.prompt,
    helpers: {},
    commands: [],
    stdoutText: "",
    stderrText: "",
    skillLoads: 0,
  };
  const startedAt = Date.now();
  let finalText = "";
  let apiError = null;
  let steps = 0;
  let messageCount = 0;
  try {
    await task.setup?.(ctx);
    const tools =
      mode === "with"
        ? [RUN_COMMAND_TOOL, WRITE_FILE_TOOL, LOAD_SKILL_TOOL]
        : [RUN_COMMAND_TOOL, WRITE_FILE_TOOL];
    const messages = [
      { role: "system", content: buildSystemPrompt(mode, dir, skill) },
      { role: "user", content: ctx.prompt },
    ];
    for (let step = 0; step < MAX_STEPS; step += 1) {
      steps += 1;
      const { message } = await chat(messages, tools, config);
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const assistantMessage = {
        role: "assistant",
        content: toolCalls.length > 0 ? message.content ?? null : message.content ?? "",
        ...(typeof message.reasoning_content === "string" && message.reasoning_content
          ? { reasoning_content: message.reasoning_content }
          : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      };
      messages.push(assistantMessage);
      messageCount = messages.length;
      if (toolCalls.length === 0) {
        finalText = message.content ?? "";
        break;
      }
      for (const call of toolCalls) {
        if (ctx.commands.length >= MAX_COMMANDS) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify({ error: "达到单任务命令调用上限" }),
          });
          continue;
        }
        const name = call.function?.name ?? "";
        let args = {};
        try {
          args = JSON.parse(call.function?.arguments || "{}");
        } catch {
          args = {};
        }
        let content;
        if (name === "load_skill") {
          ctx.skillLoads += 1;
          try {
            content = await loadSkillTool(skill, String(args.name ?? ""), args.file);
          } catch (error) {
            content = `错误：${error instanceof Error ? error.message : String(error)}`;
          }
        } else if (name === "write_file") {
          const relativePath = typeof args.path === "string" ? args.path.trim() : "";
          const fileContent = typeof args.content === "string" ? args.content : "";
          try {
            if (!relativePath || path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
              throw new Error("path 必须是工作区内的相对路径");
            }
            const absolute = path.resolve(dir, relativePath);
            if (!absolute.startsWith(`${path.resolve(dir)}${path.sep}`)) {
              throw new Error("路径超出工作区");
            }
            await fs.mkdir(path.dirname(absolute), { recursive: true });
            await fs.writeFile(absolute, fileContent, "utf8");
            content = JSON.stringify({ ok: true, path: relativePath, bytes: Buffer.byteLength(fileContent, "utf8") });
          } catch (error) {
            content = JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        } else if (name === "run_command") {
          const command = typeof args.command === "string" ? args.command : "";
          const timeoutMs =
            typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
              ? Math.min(Math.max(Math.round(args.timeoutMs), 1000), 30000)
              : 20000;
          const result = await runCommand(command, dir, timeoutMs);
          const errorType =
            result.exitCode === 0 && !result.timedOut
              ? null
              : result.timedOut
                ? "timeout"
                : classifyError(command, `${result.stdout}\n${result.stderr}`);
          ctx.commands.push({ command, ...result, errorType });
          ctx.stdoutText += `${result.stdout}\n`;
          ctx.stderrText += `${result.stderr}\n`;
          content = JSON.stringify({
            exitCode: result.exitCode,
            stdout: result.stdout.slice(0, MAX_OUTPUT_CHARS),
            stderr: result.stderr.slice(0, 2000),
            timedOut: result.timedOut,
          });
        } else {
          content = `未知工具：${name}`;
        }
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
      if (ctx.commands.length >= MAX_COMMANDS) {
        finalText = "（达到单任务命令调用上限）";
        break;
      }
    }
  } catch (error) {
    apiError = error instanceof Error ? error.message : String(error);
  }
  let verification = { ok: false, detail: "未验证" };
  try {
    ctx.finalText = finalText;
    verification = await task.verify(ctx);
  } catch (error) {
    verification = { ok: false, detail: `验证异常：${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    await task.cleanup?.(ctx);
  } catch {
    // 忽略清理异常
  }
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  const failedCommands = ctx.commands.filter((item) => item.errorType);
  return {
    taskId: task.id,
    title: task.title,
    mode,
    prompt: ctx.prompt,
    verified: Boolean(verification.ok),
    detail: verification.detail,
    firstPass: Boolean(verification.ok) && failedCommands.length === 0,
    commandCount: ctx.commands.length,
    failedCommandCount: failedCommands.length,
    errorTypes: failedCommands.map((item) => item.errorType),
    commands: ctx.commands.map((item) => ({
      command: item.command,
      exitCode: item.exitCode,
      timedOut: item.timedOut,
      errorType: item.errorType,
      stdout: item.stdout.slice(0, 600),
      stderr: item.stderr.slice(0, 400),
    })),
    skillLoads: ctx.skillLoads,
    steps,
    messageCount,
    finalText: finalText.slice(0, 600),
    apiError,
    durationMs: Date.now() - startedAt,
  };
}

function summarize(results, mode) {
  const subset = results.filter((item) => item.mode === mode);
  const total = subset.length;
  const verified = subset.filter((item) => item.verified).length;
  const firstPass = subset.filter((item) => item.firstPass).length;
  const commandCount = subset.reduce((sum, item) => sum + item.commandCount, 0);
  const failedCommands = subset.reduce((sum, item) => sum + item.failedCommandCount, 0);
  const skillLoads = subset.reduce((sum, item) => sum + item.skillLoads, 0);
  const errorTypes = {};
  for (const item of subset) {
    for (const type of item.errorTypes) {
      errorTypes[type] = (errorTypes[type] ?? 0) + 1;
    }
  }
  return {
    total,
    verified,
    verifiedRate: total ? verified / total : 0,
    firstPass,
    firstPassRate: total ? firstPass / total : 0,
    avgCommands: total ? commandCount / total : 0,
    failedCommands,
    avgSkillLoads: total ? skillLoads / total : 0,
    errorTypes,
  };
}

function formatPercent(value) {
  return `${Math.round(value * 100)}%`;
}

function buildMarkdown({ results, summaries, config, startedAt, finishedAt, durationMs, taskIds }) {
  const lines = [];
  lines.push("# Windows Skill 评测报告");
  lines.push("");
  lines.push(`- 生成时间：${new Date().toISOString()}`);
  lines.push(`- 模型：${config.model}（${config.baseUrl}）`);
  lines.push(`- 任务数：${taskIds.length}`);
  lines.push(`- 评测耗时：${(durationMs / 1000).toFixed(1)} 秒`);
  lines.push("");
  lines.push("## 指标定义");
  lines.push("");
  lines.push("- **首次成功**：任务验证通过，且没有出现任何失败的命令调用（exitCode 非 0 或超时）。");
  lines.push("- **成功**：任务最终验证通过（允许中途失败后重试）。");
  lines.push("- **重试/失败命令**：失败的命令调用次数；其错误类型按 stderr/stdout 关键词归类。");
  lines.push("");
  lines.push("## 迭代说明");
  lines.push("");
  lines.push("首轮评测发现基线模型对常见 Windows 命令已有一定能力，但启用 Skill 后模型仍可能在 `cmd` 中塞入多行 PowerShell / here-string、用 `echo` 拼 `.ps1` 脚本，或做过多探测。据此迭代 `SKILL.md` 与 `references/scripting-patterns.md`：");
  lines.push("");
  lines.push("- 禁止在 `run_command` 中写多行 PowerShell / here-string，复杂逻辑用 `write_file` 生成 `.ps1` 后用 `-File` 执行；");
  lines.push("- 增加不要用 `echo` 拼脚本、按需探测 `pwsh`、完成后一条简短验证即可等规则；");
  lines.push("- 补充内容检索、JSON 字段、含空格/`&` 路径的推荐写法；");
  lines.push("- 评测 harness 提供 `write_file` 工具并修正列表类任务验证逻辑，使环境贴近真实 Agent。");
  lines.push("");
  lines.push("## 汇总对比");
  lines.push("");
  lines.push("| 指标 | 禁用 windows-shell（基线） | 启用 windows-shell |");
  lines.push("| --- | --- | --- |");
  const without = summaries.without;
  const withSkill = summaries.with;
  const row = (label, key, format = (v) => String(v)) => {
    const a = without && withSkill ? format(without[key]) : without ? format(without[key]) : "—";
    const b = withSkill ? format(withSkill[key]) : "—";
    lines.push(`| ${label} | ${a} | ${b} |`);
  };
  row("任务数", "total");
  row("任务成功率", "verifiedRate", formatPercent);
  row("首次成功率", "firstPassRate", formatPercent);
  row("平均命令调用次数", "avgCommands", (v) => v.toFixed(2));
  row("失败命令总数（重试）", "failedCommands");
  row("平均 load_skill 次数", "avgSkillLoads", (v) => v.toFixed(2));
  lines.push("");
  lines.push("## 分任务结果");
  lines.push("");
  lines.push("| 任务 | 基线结果 | 基线首次成功 | 基线命令/失败 | 启用结果 | 启用首次成功 | 启用命令/失败 | 错误类型 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const taskId of taskIds) {
    const base = results.find((item) => item.taskId === taskId && item.mode === "without");
    const enabled = results.find((item) => item.taskId === taskId && item.mode === "with");
    const cell = (item, field) => (item ? (field === "verified" ? (item.verified ? "✅" : "❌") : field === "firstPass" ? (item.firstPass ? "✅" : "❌") : `${item.commandCount}/${item.failedCommandCount}`) : "—");
    const errors = [...new Set([...(base?.errorTypes ?? []), ...(enabled?.errorTypes ?? [])])].join("、") || "—";
    const title = enabled?.title ?? base?.title ?? taskId;
    lines.push(`| ${title}（${taskId}） | ${cell(base, "verified")} | ${cell(base, "firstPass")} | ${cell(base, "commands")} | ${cell(enabled, "verified")} | ${cell(enabled, "firstPass")} | ${cell(enabled, "commands")} | ${errors} |`);
  }
  lines.push("");
  if (without && withSkill) {
    const errorList = (summary) =>
      Object.entries(summary.errorTypes)
        .sort((a, b) => b[1] - a[1])
        .map(([type, count]) => `${type} × ${count}`)
        .join("；") || "无";
    lines.push("## 错误类型分布");
    lines.push("");
    lines.push(`- 基线：${errorList(without)}`);
    lines.push(`- 启用 windows-shell：${errorList(withSkill)}`);
    lines.push("");
  }
  lines.push("## 逐任务详情");
  lines.push("");
  for (const taskId of taskIds) {
    for (const mode of ["without", "with"]) {
      const item = results.find((entry) => entry.taskId === taskId && entry.mode === mode);
      if (!item) {
        continue;
      }
      lines.push(`### ${item.title}（${taskId}）· ${mode === "with" ? "启用 windows-shell" : "基线"}`);
      lines.push("");
      lines.push(`- 结果：${item.verified ? "成功" : "失败"}（${item.detail}）；首次成功：${item.firstPass ? "是" : "否"}；命令 ${item.commandCount} 次，失败 ${item.failedCommandCount} 次；load_skill ${item.skillLoads} 次`);
      if (item.apiError) {
        lines.push(`- API 错误：${item.apiError}`);
      }
      lines.push(`- 最终回复：${(item.finalText || "（无）").replace(/\s+/g, " ").slice(0, 240)}`);
      if (item.commands.length > 0) {
        lines.push("- 命令记录：");
        for (const command of item.commands) {
          const status = command.errorType
            ? `失败（${command.errorType}）`
            : command.timedOut
              ? "超时"
              : `exit ${command.exitCode}`;
          lines.push(`  - \`${command.command.replace(/\s+/g, " ").slice(0, 160)}\` → ${status}`);
          if (command.errorType && command.stderr) {
            lines.push(`    - stderr：${command.stderr.replace(/\s+/g, " ").slice(0, 200)}`);
          }
        }
      }
      lines.push("");
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadModelConfig();
  const skill = await loadSkillDefinition();
  let tasks = TASKS;
  if (args.tasks) {
    const selected = new Set(args.tasks);
    tasks = tasks.filter((task) => selected.has(task.id));
    if (tasks.length === 0) {
      throw new Error(`未找到任务：${args.tasks.join(",")}`);
    }
  }
  const modes = args.mode === "both" ? ["without", "with"] : [args.mode];
  const startedAt = Date.now();
  console.log(`[eval] model=${config.model} tasks=${tasks.length} modes=${modes.join(",")}`);
  const results = [];
  for (const mode of modes) {
    for (const task of tasks) {
      process.stdout.write(`[eval] ${mode === "with" ? "skill" : "base "} ${task.id} ... `);
      const result = await runTask(task, mode, config, skill);
      results.push(result);
      console.log(
        `${result.verified ? "PASS" : "FAIL"} first=${result.firstPass ? "Y" : "N"} cmd=${result.commandCount}/${result.failedCommandCount} skill=${result.skillLoads} ${result.apiError ? `apiError=${result.apiError}` : ""}`,
      );
    }
  }
  const finishedAt = Date.now();
  const taskIds = tasks.map((task) => task.id);
  const summaries = {
    without: modes.includes("without") ? summarize(results, "without") : null,
    with: modes.includes("with") ? summarize(results, "with") : null,
  };
  const payload = {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    durationMs: finishedAt - startedAt,
    model: config.model,
    baseUrl: config.baseUrl,
    taskIds,
    summaries,
    results,
  };
  const outPath = path.resolve(ROOT, args.out);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`[eval] 结果已写入 ${outPath}`);
  if (args.markdown) {
    const markdownPath = path.resolve(ROOT, args.markdown);
    const markdown = buildMarkdown({
      results,
      summaries,
      config,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      taskIds,
    });
    await fs.mkdir(path.dirname(markdownPath), { recursive: true });
    await fs.writeFile(markdownPath, markdown, "utf8");
    console.log(`[eval] 报告已写入 ${markdownPath}`);
  }
  console.log("[eval] 汇总：", JSON.stringify(summaries, null, 2));
}

main().catch((error) => {
  console.error("[eval] 失败：", error);
  process.exitCode = 1;
});
