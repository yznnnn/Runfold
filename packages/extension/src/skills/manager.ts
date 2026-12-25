import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Capability } from "@native-agent/agent-core";
import type {
  SkillContentResult,
  SkillInfo,
  SkillSource,
  ToolDefinition,
  ToolSpec,
} from "@native-agent/agent-core/types";
import { atomicWriteJson, readJsonWithRetry } from "../storage";

const SKILL_FILE_NAME = "SKILL.md";
const MAX_SKILL_FILE_BYTES = 64 * 1024;
const MAX_FILES_LISTED = 100;
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SkillPromptInfo {
  name: string;
  description: string;
}

interface ParsedSkill {
  name: string;
  description: string;
  platforms: string[];
  promptHook?: string;
}

interface SkillRecord {
  name: string;
  description: string;
  source: SkillSource;
  dir: string;
  skillFilePath: string;
  platforms: string[];
  promptHook?: string;
  files: string[];
  error?: string;
}

interface SkillsStateFile {
  schemaVersion: number;
  disabled: string[];
  approved: string[];
}

export interface SkillManagerOptions {
  builtinDir: string;
  userDir: string;
  projectRoots: string[];
  stateFilePath: string;
  log: (line: string) => void;
  platform?: string;
}

function currentPlatformName(): string {
  if (process.platform === "win32") {
    return "windows";
  }
  if (process.platform === "darwin") {
    return "macos";
  }
  return "linux";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function parseScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        return JSON.parse(value) as string;
      } catch {
        return value.slice(1, -1);
      }
    }
    if (value.startsWith("'") && value.endsWith("'")) {
      return value.slice(1, -1).replace(/''/g, "'");
    }
  }
  return value;
}

function parseInlineArray(raw: string): string[] {
  const value = raw.trim();
  if (!value.startsWith("[") || !value.endsWith("]")) {
    return [];
  }
  return value
    .slice(1, -1)
    .split(",")
    .map((item) => parseScalar(item))
    .filter(Boolean);
}

/**
 * 解析 SKILL.md 的 YAML frontmatter 子集：
 * 支持 key: value、引号、inline 数组、metadata 嵌套键、| / > 块文本与 - 列表。
 */
export function parseFrontmatter(text: string): Record<string, unknown> {
  const normalized = stripBom(text).replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) {
    throw new Error("缺少 YAML frontmatter（文件需以 --- 开头）");
  }
  const lines = match[1]!.split("\n");
  const result: Record<string, unknown> = {};
  let currentKey = "";
  let blockMode: "literal" | "folded" | null = null;
  let blockLines: string[] = [];

  const flushBlock = (): void => {
    if (!blockMode || !currentKey) {
      blockMode = null;
      blockLines = [];
      return;
    }
    const dedented = blockLines.map((line) => line.replace(/^\s+/, ""));
    result[currentKey] = blockMode === "literal" ? dedented.join("\n") : dedented.join(" ").trim();
    blockMode = null;
    blockLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) {
      if (blockMode) {
        blockLines.push(line);
      }
      continue;
    }
    const indented = /^\s+/.test(line);
    if (blockMode) {
      if (indented || line.trim() === "") {
        blockLines.push(line);
        continue;
      }
      flushBlock();
    }
    if (indented) {
      const trimmed = line.trim();
      if (currentKey === "metadata") {
        const nested = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
        if (nested) {
          const existing = isRecord(result.metadata) ? result.metadata : {};
          existing[nested[1]!] = parseScalar(nested[2] ?? "");
          result.metadata = existing;
        }
      } else if (trimmed.startsWith("- ")) {
        const existing = Array.isArray(result[currentKey]) ? (result[currentKey] as unknown[]) : [];
        existing.push(parseScalar(trimmed.slice(2)));
        result[currentKey] = existing;
      }
      continue;
    }
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!top) {
      continue;
    }
    currentKey = top[1]!;
    const rawValue = (top[2] ?? "").trim();
    if (rawValue === "|" || rawValue === ">") {
      blockMode = rawValue === "|" ? "literal" : "folded";
      blockLines = [];
      continue;
    }
    if (rawValue === "") {
      result[currentKey] = currentKey === "metadata" ? {} : [];
      continue;
    }
    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      result[currentKey] = parseInlineArray(rawValue);
    } else {
      result[currentKey] = parseScalar(rawValue);
    }
  }
  flushBlock();
  return result;
}

function parseSkillMetadata(text: string, dirName: string): ParsedSkill {
  const data = parseFrontmatter(text);
  const name = typeof data.name === "string" ? data.name.trim() : "";
  const description = typeof data.description === "string" ? data.description.trim() : "";
  if (!name) {
    throw new Error("frontmatter 缺少 name");
  }
  if (name.length > 64 || !NAME_PATTERN.test(name)) {
    throw new Error(`name 必须是 1-64 位小写字母、数字或连字符：${name}`);
  }
  if (name !== dirName) {
    throw new Error(`name（${name}）必须与目录名（${dirName}）一致`);
  }
  if (!description) {
    throw new Error("frontmatter 缺少 description");
  }
  if (description.length > 1024) {
    throw new Error("description 超过 1024 字符");
  }
  let platforms: string[] = [];
  if (Array.isArray(data.platforms)) {
    platforms = data.platforms
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  } else if (typeof data.platforms === "string" && data.platforms.trim()) {
    platforms = data.platforms
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  }
  const metadata = isRecord(data.metadata) ? data.metadata : {};
  const rawHook = metadata["prompt-hook"] ?? metadata.promptHook ?? metadata.hook;
  const promptHook =
    typeof rawHook === "string" && rawHook.trim() ? rawHook.trim().slice(0, 500) : undefined;
  return {
    name,
    description,
    platforms,
    ...(promptHook ? { promptHook } : {}),
  };
}

async function listBundledFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 4 || files.length >= MAX_FILES_LISTED) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_FILES_LISTED || entry.isSymbolicLink()) {
        break;
      }
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, relative, depth + 1);
      } else if (entry.isFile() && relative !== SKILL_FILE_NAME) {
        files.push(relative);
      }
    }
  };
  await walk(dir, "", 0);
  return files;
}

export class SkillManager {
  private readonly log: (line: string) => void;
  private readonly platform: string;
  private readonly stateFilePath: string;
  private readonly projectSkillDirs: string[];
  private records = new Map<string, SkillRecord>();
  private state: SkillsStateFile = { schemaVersion: 1, disabled: [], approved: [] };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: SkillManagerOptions) {
    this.log = options.log;
    this.platform = options.platform ?? currentPlatformName();
    this.stateFilePath = options.stateFilePath;
    this.projectSkillDirs = options.projectRoots.flatMap((root) => [
      path.join(root, ".claude", "skills"),
      path.join(root, ".agents", "skills"),
      path.join(root, ".github", "skills"),
    ]);
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.log(
          `[skills] 变更监听器异常：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async init(): Promise<void> {
    await this.loadState();
    await this.scan();
  }

  async refresh(): Promise<void> {
    await this.loadState();
    await this.scan();
    this.notify();
  }

  private async loadState(): Promise<void> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.stateFilePath, this.log);
    if (result.status === "ok" && isRecord(result.value)) {
      this.state = {
        schemaVersion: 1,
        disabled: Array.isArray(result.value.disabled)
          ? result.value.disabled.filter((item): item is string => typeof item === "string")
          : [],
        approved: Array.isArray(result.value.approved)
          ? result.value.approved.filter((item): item is string => typeof item === "string")
          : [],
      };
    } else {
      this.state = { schemaVersion: 1, disabled: [], approved: [] };
    }
  }

  private async persistState(): Promise<void> {
    await atomicWriteJson(this.stateFilePath, this.state);
  }

  private async scan(): Promise<void> {
    const discovered: SkillRecord[] = [];
    const dirs: Array<{ source: SkillSource; dir: string }> = [
      { source: "builtin", dir: this.options.builtinDir },
      { source: "user", dir: this.options.userDir },
      ...this.projectSkillDirs.map((dir) => ({ source: "project" as const, dir })),
    ];

    for (const { source, dir } of dirs) {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          continue;
        }
        const skillDir = path.join(dir, entry.name);
        const skillFilePath = path.join(skillDir, SKILL_FILE_NAME);
        try {
          const text = await fs.readFile(skillFilePath, "utf8");
          const parsed = parseSkillMetadata(text, entry.name);
          const files = await listBundledFiles(skillDir);
          discovered.push({
            name: parsed.name,
            description: parsed.description,
            source,
            dir: skillDir,
            skillFilePath,
            platforms: parsed.platforms,
            ...(parsed.promptHook ? { promptHook: parsed.promptHook } : {}),
            files,
          });
        } catch (error) {
          // 目录存在但 SKILL.md 缺失/解析失败时仍记录错误，供管理界面展示
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            continue;
          }
          const message = error instanceof Error ? error.message : String(error);
          this.log(`[skills] 跳过无效技能 ${source}:${entry.name}：${message}`);
          discovered.push({
            name: entry.name,
            description: "",
            source,
            dir: skillDir,
            skillFilePath,
            platforms: [],
            files: [],
            error: message,
          });
        }
      }
    }

    const merged = new Map<string, SkillRecord>();
    for (const source of ["builtin", "user", "project"] as const) {
      for (const record of discovered) {
        if (record.source === source) {
          merged.set(record.name, record);
        }
      }
    }
    this.records = merged;
  }

  private stateKey(record: SkillRecord): string {
    return `${record.source}:${record.name}`;
  }

  private isPlatformSupported(record: SkillRecord): boolean {
    return record.platforms.length === 0 || record.platforms.includes(this.platform);
  }

  private isEnabled(record: SkillRecord): boolean {
    if (record.error || !this.isPlatformSupported(record)) {
      return false;
    }
    const key = this.stateKey(record);
    if (this.state.disabled.includes(key)) {
      return false;
    }
    if (record.source === "project") {
      return this.state.approved.includes(key);
    }
    return true;
  }

  private getUsableRecords(): SkillRecord[] {
    return [...this.records.values()].filter(
      (record) => !record.error && this.isPlatformSupported(record) && this.isEnabled(record),
    );
  }

  getSnapshot(): SkillInfo[] {
    const sourceOrder: Record<SkillSource, number> = { builtin: 0, user: 1, project: 2 };
    return [...this.records.values()]
      .map((record): SkillInfo => ({
        name: record.name,
        description: record.description,
        source: record.source,
        enabled: this.isEnabled(record),
        platformSupported: this.isPlatformSupported(record),
        platforms: record.platforms,
        ...(record.promptHook ? { promptHook: record.promptHook } : {}),
        files: record.files,
        ...(record.error ? { error: record.error } : {}),
      }))
      .sort(
        (a, b) =>
          sourceOrder[a.source] - sourceOrder[b.source] || a.name.localeCompare(b.name),
      );
  }

  getPromptSkills(): SkillPromptInfo[] {
    return this.getUsableRecords().map((record) => ({
      name: record.name,
      description: record.description,
    }));
  }

  getPromptHooks(): string[] {
    return this.getUsableRecords()
      .map((record) => record.promptHook)
      .filter((hook): hook is string => typeof hook === "string" && hook.trim().length > 0);
  }

  getDirectories(): string[] {
    return [this.options.builtinDir, this.options.userDir, ...this.projectSkillDirs];
  }

  /** 技能能力：存在可用技能时提供 load_skill 工具与对应的提示词片段 */
  getCapability(): Capability | null {
    const tool = this.getToolDefinition();
    if (!tool) {
      return null;
    }
    const skills = this.getPromptSkills().filter(
      (skill) => skill.name.trim().length > 0 && skill.description.trim().length > 0,
    );
    if (skills.length === 0) {
      return { id: "skills", tools: [tool] };
    }
    const promptHooks = this.getPromptHooks();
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

  getToolDefinition(): ToolDefinition | null {
    const usable = this.getUsableRecords();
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
        const text = await this.loadForAgent(name, file);
        return { ok: true, content: text };
      },
    };
  }

  async loadForAgent(name: string, file?: string): Promise<string> {
    const record = [...this.records.values()].find(
      (item) =>
        item.name === name &&
        !item.error &&
        this.isPlatformSupported(item) &&
        this.isEnabled(item),
    );
    if (!record) {
      const available = this.getUsableRecords()
        .map((item) => item.name)
        .join("、");
      throw new Error(
        `技能不可用：${name}${available ? `（可用：${available}）` : "（当前没有已启用的可用技能）"}`,
      );
    }
    if (file) {
      const content = await this.readBundledFile(record, file);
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

  private async readBundledFile(record: SkillRecord, file: string): Promise<string> {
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

  /** 管理界面查看技能内容（不要求启用，但要求解析成功） */
  async getContent(name: string): Promise<SkillContentResult> {
    const record = [...this.records.values()].find((item) => item.name === name && !item.error);
    if (!record) {
      throw new Error(`未找到技能：${name}`);
    }
    const raw = await fs.readFile(record.skillFilePath, "utf8");
    const content = stripBom(raw).replace(/\r\n/g, "\n");
    return { name: record.name, content, files: record.files };
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const record = [...this.records.values()].find((item) => item.name === name && !item.error);
    if (!record) {
      throw new Error(`未找到技能：${name}`);
    }
    if (!this.isPlatformSupported(record)) {
      throw new Error(`技能 ${name} 不适用于当前平台（${this.platform}）`);
    }
    const key = this.stateKey(record);
    const disabled = new Set(this.state.disabled);
    const approved = new Set(this.state.approved);
    if (enabled) {
      disabled.delete(key);
      if (record.source === "project") {
        approved.add(key);
      } else {
        approved.delete(key);
      }
    } else {
      disabled.add(key);
      approved.delete(key);
    }
    this.state = {
      schemaVersion: 1,
      disabled: [...disabled],
      approved: [...approved],
    };
    await this.persistState();
    this.notify();
  }
}
