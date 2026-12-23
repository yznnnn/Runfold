import type { ToolDefinition, ToolSpec } from "./types";

function stringProp(description: string) {
  return { type: "string", description };
}

const readFileSpec: ToolSpec = {
  name: "read_file",
  description:
    "读取工作区内的文本文件。可用 startLine / endLine 指定 1-based 行范围，不传时默认返回前 500 行。",
  parameters: {
    type: "object",
    properties: {
      path: stringProp("相对于工作区根目录的文件路径"),
      startLine: { type: "number", description: "起始行（1-based，可选）" },
      endLine: { type: "number", description: "结束行（1-based，可选）" },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

const writeFileSpec: ToolSpec = {
  name: "write_file",
  description: "创建或覆盖工作区内的文件，必须提供完整文件内容。此操作需要用户审批。",
  parameters: {
    type: "object",
    properties: {
      path: stringProp("相对于工作区根目录的文件路径"),
      content: { type: "string", description: "完整的文件内容" },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  requiresApproval: true,
};

const editFileSpec: ToolSpec = {
  name: "edit_file",
  description:
    "对工作区内的文件做精确文本替换。oldText 必须在文件中恰好匹配一次；未匹配或多处匹配都会报错且不做修改。此操作需要用户审批。",
  parameters: {
    type: "object",
    properties: {
      path: stringProp("相对于工作区根目录的文件路径"),
      oldText: { type: "string", description: "要被替换的原文，必须在文件中唯一匹配" },
      newText: { type: "string", description: "替换后的新文本" },
    },
    required: ["path", "oldText", "newText"],
    additionalProperties: false,
  },
  requiresApproval: true,
};

const runCommandSpec: ToolSpec = {
  name: "run_command",
  description: "在工作区根目录执行 shell 命令并返回退出码与输出。此操作需要用户审批。",
  parameters: {
    type: "object",
    properties: {
      command: stringProp("要执行的命令"),
      timeoutMs: { type: "number", description: "超时时间（毫秒），默认 60000" },
    },
    required: ["command"],
    additionalProperties: false,
  },
  requiresApproval: true,
};

export const defaultToolSpecs: ToolSpec[] = [
  readFileSpec,
  writeFileSpec,
  editFileSpec,
  runCommandSpec,
];

function asString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`参数 ${name} 必须是非空字符串`);
  }
  return value;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export const defaultTools: ToolDefinition[] = [
  {
    spec: readFileSpec,
    async execute(args, { host }) {
      const path = asString(args.path, "path");
      const result = await host.readFile(path, {
        startLine: asOptionalNumber(args.startLine),
        endLine: asOptionalNumber(args.endLine),
      });
      return { ok: true, content: json({ path, ...result }) };
    },
  },
  {
    spec: writeFileSpec,
    async execute(args, { host }) {
      const path = asString(args.path, "path");
      if (typeof args.content !== "string") {
        throw new Error("参数 content 必须是字符串");
      }
      const result = await host.writeFile(path, args.content);
      return { ok: true, content: json(result) };
    },
  },
  {
    spec: editFileSpec,
    async execute(args, { host }) {
      const path = asString(args.path, "path");
      const oldText = asString(args.oldText, "oldText");
      if (typeof args.newText !== "string") {
        throw new Error("参数 newText 必须是字符串");
      }
      const result = await host.editFile(path, oldText, args.newText);
      return { ok: true, content: json(result) };
    },
  },
  {
    spec: runCommandSpec,
    async execute(args, { host }) {
      const command = asString(args.command, "command");
      const result = await host.runCommand(command, {
        timeoutMs: asOptionalNumber(args.timeoutMs),
      });
      return { ok: result.exitCode === 0 && !result.timedOut, content: json(result) };
    },
  },
];
