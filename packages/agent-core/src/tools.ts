import { normalizeHttpUrl } from "./search.ts";
import type {
  ChatMessage,
  SearchFilesResult,
  ToolDefinition,
  ToolSpec,
  UserQuestion,
  UserQuestionOption,
} from "./types.ts";

function stringProp(description: string) {
  return { type: "string", description };
}

const IMAGE_FILE_PATTERN = /\.(png|jpe?g|webp|gif)$/i;

const readFileSpec: ToolSpec = {
  name: "read_file",
  description:
    "读取工作区内的文本文件。可用 startLine / endLine 指定 1-based 行范围，不传时默认返回前 500 行。也可以读取图片文件（PNG/JPEG/WebP/GIF），会把图片作为视觉内容附在工具结果之后（需要当前模型支持图片输入）。",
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

const searchFilesSpec: ToolSpec = {
  name: "search_files",
  description:
    "在工作区内按文件名或文件内容检索代码（只读，无需审批）。用 glob 匹配文件路径（支持 *、?、**、{a,b}；不含 / 时匹配文件名，如 *.ts）；用 pattern 按 JavaScript 正则逐行匹配内容，返回 `路径:行号: 内容`；只传 glob 时返回匹配的文件列表。至少提供 glob 或 pattern 之一，自动跳过 node_modules、.git 与二进制文件。",
  parameters: {
    type: "object",
    properties: {
      pattern: stringProp("逐行匹配的内容正则（JavaScript 正则语法）；与 glob 至少提供一个"),
      glob: stringProp("匹配文件路径的 glob，如 **/*.ts、src/**/*.{ts,tsx}、*.json；与 pattern 至少提供一个"),
      path: stringProp("搜索起始目录或文件（相对于工作区根目录，可选，默认整个工作区）"),
      caseSensitive: { type: "boolean", description: "内容匹配是否区分大小写，默认 false" },
      maxResults: { type: "number", description: "最多返回的文件数或匹配条数（默认 100，上限 500）" },
    },
    additionalProperties: false,
  },
};

const askUserSpec: ToolSpec = {
  name: "ask_user",
  description:
    "向用户提出一组选择题，用于澄清需求或让用户拍板某个决策。仅在无法从工作区或上下文推断、且不同选择会实质影响实现方向时使用。一次调用可包含 1-4 个相关问题，每题提供 2-4 个选项（推荐项放第一位），用户可以直接点选、输入自定义回答或跳过。用户的选择会作为工具结果返回。",
  parameters: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        description: "要询问用户的问题列表（1-4 个）",
        items: {
          type: "object",
          properties: {
            header: {
              type: "string",
              description: "简短的分类标签（可选，建议不超过 12 个字符）",
            },
            question: { type: "string", description: "完整的问题文本" },
            options: {
              type: "array",
              description: "候选选项（2-4 个），推荐项放在第一位",
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "选项名称（简短）" },
                  description: { type: "string", description: "选项说明或取舍（可选）" },
                },
                required: ["label"],
                additionalProperties: false,
              },
            },
            multiSelect: {
              type: "boolean",
              description: "是否允许多选，默认 false",
            },
            allowCustom: {
              type: "boolean",
              description: "是否允许自由输入自定义回答，默认 true",
            },
          },
          required: ["question", "options"],
          additionalProperties: false,
        },
      },
    },
    required: ["questions"],
    additionalProperties: false,
  },
};

const MAX_USER_QUESTIONS = 4;
const MIN_USER_OPTIONS = 2;
const MAX_USER_OPTIONS = 4;

function parseUserQuestions(raw: unknown): UserQuestion[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_USER_QUESTIONS) {
    throw new Error(`参数 questions 必须是包含 1-${MAX_USER_QUESTIONS} 个问题的数组`);
  }
  return raw.map((item, index) => {
    const record = item as Record<string, unknown> | null;
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new Error(`questions[${index}] 必须是对象`);
    }
    const question = typeof record.question === "string" ? record.question.trim() : "";
    if (!question) {
      throw new Error(`questions[${index}].question 必须是非空字符串`);
    }
    if (
      !Array.isArray(record.options) ||
      record.options.length < MIN_USER_OPTIONS ||
      record.options.length > MAX_USER_OPTIONS
    ) {
      throw new Error(
        `questions[${index}].options 必须包含 ${MIN_USER_OPTIONS}-${MAX_USER_OPTIONS} 个选项`,
      );
    }
    const seen = new Set<string>();
    const options: UserQuestionOption[] = record.options.map((option, optionIndex) => {
      const opt = option as Record<string, unknown> | null;
      const label = opt && typeof opt.label === "string" ? opt.label.trim() : "";
      if (!label) {
        throw new Error(`questions[${index}].options[${optionIndex}].label 必须是非空字符串`);
      }
      if (seen.has(label)) {
        throw new Error(`questions[${index}].options 中存在重复选项：${label}`);
      }
      seen.add(label);
      const description =
        opt && typeof opt.description === "string" && opt.description.trim()
          ? opt.description.trim()
          : undefined;
      return { label, ...(description ? { description } : {}) };
    });
    const header =
      typeof record.header === "string" && record.header.trim()
        ? record.header.trim().slice(0, 24)
        : undefined;
    return {
      id: `q${index + 1}`,
      ...(header ? { header } : {}),
      question,
      options,
      ...(typeof record.multiSelect === "boolean" ? { multiSelect: record.multiSelect } : {}),
      ...(typeof record.allowCustom === "boolean" ? { allowCustom: record.allowCustom } : {}),
    };
  });
}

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
  searchFilesSpec,
  askUserSpec,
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

const MAX_SEARCH_RESULTS = 500;

/** 把检索结果格式化为紧凑的纯文本，比 JSON 更省 token 也更易读 */
function formatSearchResult(result: SearchFilesResult, hasPattern: boolean): string {
  const lines: string[] = [];
  if (hasPattern) {
    if (result.matches.length === 0) {
      return "未找到匹配的内容。";
    }
    lines.push(`匹配结果（${result.matches.length} 条）：`);
    for (const match of result.matches) {
      lines.push(`${match.path}:${match.line}: ${match.text}`);
    }
  } else {
    if (result.files.length === 0) {
      return "未找到匹配的文件。";
    }
    lines.push(`匹配文件（${result.files.length} 个）：`);
    lines.push(...result.files);
  }
  if (result.truncated) {
    lines.push("（结果已达上限，已截断。请缩小 path/glob 范围、提供更精确的 pattern 或增大 maxResults。）");
  }
  return lines.join("\n");
}

export const coreTools: ToolDefinition[] = [
  {
    spec: readFileSpec,
    async execute(args, { host }) {
      const path = asString(args.path, "path");
      if (IMAGE_FILE_PATTERN.test(path) && host.readImage) {
        const image = await host.readImage(path);
        return {
          ok: true,
          content: json({
            path,
            type: "image",
            mime: image.mime,
            bytes: image.bytes,
            ...(image.width !== undefined ? { width: image.width } : {}),
            ...(image.height !== undefined ? { height: image.height } : {}),
            message: "图片内容已随工具结果附带，可直接查看图片。",
          }),
          images: [image.attachment],
        };
      }
      const result = await host.readFile(path, {
        startLine: asOptionalNumber(args.startLine),
        endLine: asOptionalNumber(args.endLine),
      });
      return { ok: true, content: json({ path, ...result }) };
    },
  },
  {
    spec: writeFileSpec,
    describeApproval(args) {
      const path = typeof args.path === "string" ? args.path : "(未知路径)";
      const content = typeof args.content === "string" ? args.content : "";
      return {
        summary: `写入文件：${path}（${content.length} 字符）`,
        preview: content.length > 1200 ? `${content.slice(0, 1200)}\n…(内容已截断)` : content,
      };
    },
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
    describeApproval(args) {
      const command = typeof args.command === "string" ? args.command : JSON.stringify(args);
      return { summary: `执行命令：${command}` };
    },
    async execute(args, { host }) {
      const command = asString(args.command, "command");
      const result = await host.runCommand(command, {
        timeoutMs: asOptionalNumber(args.timeoutMs),
      });
      return { ok: result.exitCode === 0 && !result.timedOut, content: json(result) };
    },
  },
  {
    spec: searchFilesSpec,
    async execute(args, { host }) {
      const pattern = typeof args.pattern === "string" ? args.pattern : "";
      const glob = typeof args.glob === "string" ? args.glob.trim() : "";
      if (!pattern && !glob) {
        throw new Error("至少需要提供 pattern（内容正则）或 glob（文件路径通配）之一");
      }
      if (pattern) {
        try {
          new RegExp(pattern, args.caseSensitive === true ? "" : "i");
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`pattern 不是合法的正则表达式：${reason}`);
        }
      }
      const rawMax = asOptionalNumber(args.maxResults);
      const maxResults =
        rawMax === undefined
          ? undefined
          : Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(rawMax)));
      const rootPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
      const result = await host.searchFiles({
        ...(pattern ? { pattern } : {}),
        ...(glob ? { glob } : {}),
        ...(rootPath ? { path: rootPath } : {}),
        caseSensitive: args.caseSensitive === true,
        ...(maxResults !== undefined ? { maxResults } : {}),
      });
      return { ok: true, content: formatSearchResult(result, Boolean(pattern)) };
    },
  },
  {
    spec: askUserSpec,
    async execute(args, { host, callId }) {
      const questions = parseUserQuestions(args.questions);
      const response = await host.askUser({ id: callId ?? "ask_user", questions });
      if (response.status === "cancelled") {
        return {
          ok: false,
          content: json({ status: "cancelled", message: "提问已取消。" }),
        };
      }
      if (response.status === "declined") {
        return {
          ok: true,
          content: json({
            status: "declined",
            message:
              "用户跳过了本次提问，没有选择任何选项。请根据已有信息继续，或在回复中说明你的假设与建议。",
          }),
        };
      }
      const answerMap = new Map((response.answers ?? []).map((answer) => [answer.id, answer]));
      const answers = questions.map((question) => {
        const answer = answerMap.get(question.id);
        const custom = answer?.custom?.trim();
        return {
          id: question.id,
          question: question.question,
          selected: answer?.selected ?? [],
          ...(custom ? { custom } : {}),
        };
      });
      return { ok: true, content: json({ status: "answered", answers }) };
    },
  },
];

const URL_PATTERN = /https?:\/\/[^\s"'<>()[\]{}，。；、！？]+/gi;

/** 收集用户消息与工具结果中出现过的 URL，用于限制 web_fetch 只能抓取对话上下文中的地址 */
function collectKnownUrls(messages: readonly ChatMessage[]): string[] {
  const urls = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "tool") {
      continue;
    }
    const matches = message.content.match(URL_PATTERN);
    if (!matches) {
      continue;
    }
    for (const match of matches) {
      const normalized = normalizeHttpUrl(match.replace(/[.,;:!?]+$/g, ""));
      if (normalized) {
        urls.add(normalized);
      }
    }
  }
  return [...urls];
}

export const webTools: ToolDefinition[] = [
  {
    spec: webSearchSpec,
    describeApproval(args) {
      const query = typeof args.query === "string" ? args.query : JSON.stringify(args);
      return { summary: `搜索网页：${query}` };
    },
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
    describeApproval(args) {
      const url = typeof args.url === "string" ? args.url : "(未知 URL)";
      return { summary: `读取网页：${url}` };
    },
    async execute(args, { host, signal, messages }) {
      const url = normalizeHttpUrl(asString(args.url, "url"));
      if (!url) {
        throw new Error("url 必须是合法的 http/https 地址");
      }
      if (!collectKnownUrls(messages).includes(url)) {
        throw new Error("出于安全考虑，只能抓取用户消息或搜索结果中出现过的 URL");
      }
      const result = await host.webFetch(url, { signal });
      return { ok: true, content: json(result) };
    },
  },
];

export const defaultTools: ToolDefinition[] = [...coreTools, ...webTools];
