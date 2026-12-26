import type {
  SearchFilesResult,
  ToolDefinition,
  UserQuestion,
  UserQuestionOption,
} from "@native-agent/agent-core";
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
    async execute(args, { host, signal }) {
      const command = asString(args.command, "command");
      const result = await host.runCommand(command, {
        timeoutMs: asOptionalNumber(args.timeoutMs),
        ...(signal ? { signal } : {}),
      });
      return {
        ok: result.exitCode === 0 && !result.timedOut && !result.cancelled,
        content: json(result),
      };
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
