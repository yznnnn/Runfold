import { normalizeHttpUrl } from "./search";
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
  description:
    "在工作区根目录执行 shell 命令并返回退出码与输出（Windows 为 cmd.exe，其他平台为 bash，具体见系统提示词的运行环境）。此操作需要用户审批。",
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

const webSearchSpec: ToolSpec = {
  name: "web_search",
  description:
    "搜索互联网获取最新信息，返回若干条结果的标题、URL、摘要与发布时间。需要细读某个结果时再用 web_fetch 读取全文。",
  parameters: {
    type: "object",
    properties: {
      query: stringProp("搜索关键词或问题"),
      count: { type: "number", description: "返回结果条数（1-8，默认 5）" },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

const webFetchSpec: ToolSpec = {
  name: "web_fetch",
  description:
    "抓取指定网页并返回 Markdown 正文。出于安全考虑，只能抓取用户消息或搜索结果中出现过的 URL。",
  parameters: {
    type: "object",
    properties: {
      url: stringProp("要抓取的 http/https 网页地址"),
    },
    required: ["url"],
    additionalProperties: false,
  },
};

export const defaultToolSpecs: ToolSpec[] = [
  readFileSpec,
  writeFileSpec,
  editFileSpec,
  runCommandSpec,
  webSearchSpec,
  webFetchSpec,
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

export const coreTools: ToolDefinition[] = [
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

export const webTools: ToolDefinition[] = [
  {
    spec: webSearchSpec,
    async execute(args, { host, signal }) {
      const query = asString(args.query, "query");
      const results = await host.webSearch(query, {
        count: asOptionalNumber(args.count),
        signal,
      });
      return {
        ok: true,
        content: json({
          query,
          results: results.map((item) => ({
            title: item.title,
            url: item.url,
            summary: item.summary,
            ...(item.date ? { date: item.date } : {}),
          })),
        }),
      };
    },
  },
  {
    spec: webFetchSpec,
    async execute(args, { host, signal, knownUrls }) {
      const url = normalizeHttpUrl(asString(args.url, "url"));
      if (!url) {
        throw new Error("url 必须是合法的 http/https 地址");
      }
      if (!knownUrls || !knownUrls.includes(url)) {
        throw new Error("出于安全考虑，只能抓取用户消息或搜索结果中出现过的 URL");
      }
      const result = await host.webFetch(url, { signal });
      return { ok: true, content: json(result) };
    },
  },
];

export const defaultTools: ToolDefinition[] = [...coreTools, ...webTools];
