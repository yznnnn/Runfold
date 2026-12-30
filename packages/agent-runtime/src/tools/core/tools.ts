import type {
  SearchFilesResult,
  ToolDefinition,
  UserQuestion,
  UserQuestionOption,
} from "@runfold/agent-core";
import { asOptionalNumber, asString, json } from "../shared/args.ts";
import {
  askUserSpec,
  editFileSpec,
  readFileSpec,
  runCommandSpec,
  searchFilesSpec,
  writeFileSpec,
} from "./specs.ts";

const IMAGE_FILE_PATTERN = /\.(png|jpe?g|webp|gif)$/i;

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

const MAX_SEARCH_RESULTS = 500;
/** 单次 search_files 格式化文本上限，避免长路径列表塞爆单条工具消息 */
const MAX_SEARCH_OUTPUT_CHARS = 20_000;

/** 把检索结果格式化为紧凑的纯文本，比 JSON 更省 token 也更易读 */
export function formatSearchResult(result: SearchFilesResult, hasPattern: boolean): string {
  const lines: string[] = [];
  let usedChars = 0;
  let charTruncated = false;
  const pushLine = (line: string): boolean => {
    if (usedChars + line.length + 1 > MAX_SEARCH_OUTPUT_CHARS) {
      charTruncated = true;
      return false;
    }
    lines.push(line);
    usedChars += line.length + 1;
    return true;
  };

  if (hasPattern) {
    if (result.matches.length === 0) {
      return "未找到匹配的内容。";
    }
    pushLine(`匹配结果（${result.matches.length} 条）：`);
    for (const match of result.matches) {
      if (!pushLine(`${match.path}:${match.line}: ${match.text}`)) {
        break;
      }
    }
  } else {
    if (result.files.length === 0) {
      return "未找到匹配的文件。";
    }
    pushLine(`匹配文件（${result.files.length} 个）：`);
    for (const file of result.files) {
      if (!pushLine(file)) {
        break;
      }
    }
  }
  if (result.truncated) {
    lines.push("（结果已达条数上限并截断。请缩小 path/glob 范围、提供更精确的 pattern，或增大 maxResults。）");
  }
  if (charTruncated) {
    lines.push("（结果文本过长已截断，仅显示前部分结果。请缩小 path/glob 范围、提高 pattern 精度或减小 maxResults 分批查看。）");
  }
  return lines.join("\n");
}

function hasUnquotedSemicolon(command: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ";") {
      return true;
    }
  }
  return false;
}

/** 针对容易误判的 Windows/管道失败场景给出保守说明；不修改原始 exitCode 与输出 */
export function buildRunCommandHint(result: {
  exitCode: number | null;
  stdout: string;
  command: string;
  platform?: NodeJS.Platform;
}): string | undefined {
  if (result.exitCode === 0 || result.exitCode === null) {
    return undefined;
  }
  const platform = result.platform ?? process.platform;
  if (platform === "win32" && hasUnquotedSemicolon(result.command)) {
    return "当前 run_command 通过 cmd.exe 执行，cmd 不支持用 ; 串联多条命令（; 及后面的内容会被当成前一条命令的参数）。请改用 && 连接（前一条失败即停止）或拆成多次 run_command 调用。";
  }
  if (/\|\s*findstr\b/i.test(result.command) && result.stdout.trim() === "") {
    return "命令经 findstr 过滤后没有输出行：findstr 在无匹配内容时会返回退出码 1（例如测试全部通过、没有失败关键字时也会返回 1），不一定是原命令失败。如需确认原命令结果，请去掉 findstr 单独执行。";
  }
  return undefined;
}

function buildInvalidRegexMessage(pattern: string, reason: string): string {
  const trimmed = pattern.trim();
  if (/^[^\s/\\]*\*\.[^\s/\\]+$/.test(trimmed) || /^\*\.?\{.*\}$/.test(trimmed)) {
    return `pattern 不是合法的正则表达式：${reason}。检测到 ${pattern} 是文件名通配符，按文件名/扩展名查找请改用 glob 参数（例如 glob: "${pattern}"）。`;
  }
  return `pattern 不是合法的正则表达式：${reason}。pattern 按 JavaScript 正则解析；若要匹配文件名通配请改用 glob 参数，若要匹配字面量 * 请写成 \\*。`;
}

export const coreTools: ToolDefinition[] = [
  {
    spec: readFileSpec,
    async execute(args, { env }) {
      const path = asString(args.path, "path");
      if (IMAGE_FILE_PATTERN.test(path) && env.readImage) {
        const image = await env.readImage(path);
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
      const result = await env.readFile(path, {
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
    async execute(args, { env }) {
      const path = asString(args.path, "path");
      if (typeof args.content !== "string") {
        throw new Error("参数 content 必须是字符串");
      }
      const result = await env.writeFile(path, args.content);
      return {
        ok: true,
        content: json({
          ...result,
          ...(result.created
            ? {}
            : { note: "已整体覆盖原文件内容；后续局部修改建议优先使用 edit_file。" }),
        }),
      };
    },
  },
  {
    spec: editFileSpec,
    async execute(args, { env }) {
      const path = asString(args.path, "path");
      const oldText = asString(args.oldText, "oldText");
      if (typeof args.newText !== "string") {
        throw new Error("参数 newText 必须是字符串");
      }
      const result = await env.editFile(path, oldText, args.newText);
      return { ok: true, content: json(result) };
    },
  },
  {
    spec: runCommandSpec,
    describeApproval(args) {
      const command = typeof args.command === "string" ? args.command : JSON.stringify(args);
      return { summary: `执行命令：${command}` };
    },
    async execute(args, { env, signal }) {
      const command = asString(args.command, "command");
      const result = await env.runCommand(command, {
        timeoutMs: asOptionalNumber(args.timeoutMs),
        ...(signal ? { signal } : {}),
      });
      const hint = result.timedOut || result.cancelled
        ? undefined
        : buildRunCommandHint({ ...result, command });
      return {
        ok: result.exitCode === 0 && !result.timedOut && !result.cancelled,
        content: json({ ...result, ...(hint ? { hint } : {}) }),
      };
    },
  },
  {
    spec: searchFilesSpec,
    async execute(args, { env }) {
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
          throw new Error(buildInvalidRegexMessage(pattern, reason));
        }
      }
      const rawMax = asOptionalNumber(args.maxResults);
      const maxResults =
        rawMax === undefined
          ? undefined
          : Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(rawMax)));
      const rootPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
      const result = await env.searchFiles({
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
    async execute(args, { interaction, callId }) {
      const questions = parseUserQuestions(args.questions);
      const response = await interaction.askUser({ id: callId ?? "ask_user", questions });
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
