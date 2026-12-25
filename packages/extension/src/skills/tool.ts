import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Capability } from "@native-agent/agent-core";
import type {
  SkillContentResult,
  ToolDefinition,
  ToolSpec,
} from "@native-agent/agent-core/types";
import type { SkillRecord } from "./discovery";
import { stripBom } from "./frontmatter";

const MAX_SKILL_FILE_BYTES = 64 * 1024;

/** 根据可用技能构造 load_skill 工具定义；没有可用技能时返回 null */
export function buildSkillToolDefinition(
  usable: readonly SkillRecord[],
  loadForAgent: (name: string, file?: string) => Promise<string>,
): ToolDefinition | null {
  if (usable.length === 0) {
    return null;
  }
  const names = usable.map((record) => record.name).join("、");
  const spec: ToolSpec = {
    name: "load_skill",
    description: `按名称加载可用技能的完整说明（SKILL.md）与附带资源文件列表；传入 file 可读取技能目录内的附带文件。当前可用技能：${names}。任务与技能描述匹配时应先加载正文再执行。`,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "技能名称（name 字段）" },
        file: {
          type: "string",
          description: "可选，技能目录内的相对文件路径（如 references/checklist.md）",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  };
  return {
    spec,
    describeApproval: (args) => {
      const name = typeof args.name === "string" ? args.name : "(未知技能)";
      const file = typeof args.file === "string" && args.file ? ` / ${args.file}` : "";
      return { summary: `加载技能：${name}${file}` };
    },
    execute: async (args) => {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) {
        throw new Error("参数 name 必须是非空字符串");
      }
      const file = typeof args.file === "string" && args.file.trim() ? args.file.trim() : undefined;
      const text = await loadForAgent(name, file);
      return { ok: true, content: text };
    },
  };
}

/** 技能能力：把可用技能包装为 load_skill 工具与提示词片段 */
export function buildSkillsCapability(
  usable: readonly SkillRecord[],
  loadForAgent: (name: string, file?: string) => Promise<string>,
): Capability | null {
  const tool = buildSkillToolDefinition(usable, loadForAgent);
  if (!tool) {
    return null;
  }
  const skills = usable
    .map((record) => ({ name: record.name, description: record.description }))
    .filter((skill) => skill.name.trim().length > 0 && skill.description.trim().length > 0);
  if (skills.length === 0) {
    return { id: "skills", tools: [tool] };
  }
  const promptHooks = usable
    .map((record) => record.promptHook)
    .filter((hook): hook is string => typeof hook === "string" && hook.trim().length > 0);
  const section = `可用技能（任务匹配时先用 load_skill 加载完整正文，再按其中说明执行）：\n${skills
    .map((skill) => `- ${skill.name}：${skill.description}`)
    .join("\n")}\n${
    promptHooks.length > 0
      ? `\n强制触发要求：\n${promptHooks.map((hook) => `- ${hook}`).join("\n")}`
      : ""
  }`;
  return {
    id: "skills",
    tools: [tool],
    prompt: {
      toolLines: [
        "- load_skill：按名称加载可用技能的完整说明（SKILL.md）及其附带资源文件列表。任务与技能描述匹配时，先用它读取正文再执行，不要只凭名称猜测内容。",
      ],
      sections: [section],
    },
  };
}

export async function readSkillText(record: SkillRecord, file?: string): Promise<string> {
  if (file) {
    const content = await readBundledSkillFile(record, file);
    return `技能：${record.name}\n文件：${file}\n---\n${content}`;
  }
  const raw = await fs.readFile(record.skillFilePath, "utf8");
  const body = stripBom(raw).replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---(?:\n|$)/, "");
  const filesLine =
    record.files.length > 0
      ? `附带文件（可用 load_skill(name, file) 读取）：\n${record.files.map((item) => `- ${item}`).join("\n")}\n`
      : "";
  return `技能：${record.name}\n描述：${record.description}\n${filesLine}---\n${body.trim()}\n`;
}

export async function readSkillContent(record: SkillRecord): Promise<SkillContentResult> {
  const raw = await fs.readFile(record.skillFilePath, "utf8");
  const content = stripBom(raw).replace(/\r\n/g, "\n");
  return { name: record.name, content, files: record.files };
}

async function readBundledSkillFile(record: SkillRecord, file: string): Promise<string> {
  const cleaned = file.replace(/\\/g, "/");
  if (!cleaned || path.isAbsolute(cleaned) || cleaned.split("/").includes("..")) {
    throw new Error(`非法文件路径：${file}`);
  }
  const root = path.resolve(record.dir);
  const absolute = path.resolve(root, cleaned);
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) {
    throw new Error(`文件路径超出技能目录：${file}`);
  }
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch {
    throw new Error(`技能文件不存在：${file}`);
  }
  if (!stat.isFile()) {
    throw new Error(`不是文件：${file}`);
  }
  if (stat.size > MAX_SKILL_FILE_BYTES) {
    throw new Error(`技能文件过大（上限 ${MAX_SKILL_FILE_BYTES / 1024} KB）：${file}`);
  }
  return fs.readFile(absolute, "utf8");
}
