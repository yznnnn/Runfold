import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SkillSource } from "@native-agent/agent-core/types";
import { parseSkillMetadata } from "./frontmatter";

export const SKILL_FILE_NAME = "SKILL.md";
const MAX_FILES_LISTED = 100;

export interface SkillRecord {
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

export interface SkillDirectory {
  source: SkillSource;
  dir: string;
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

/** 扫描技能目录并解析 SKILL.md；同名技能按 builtin → user → project 优先级合并 */
export async function discoverSkills(
  dirs: readonly SkillDirectory[],
  log: (line: string) => void,
): Promise<Map<string, SkillRecord>> {
  const discovered: SkillRecord[] = [];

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
        log(`[skills] 跳过无效技能 ${source}:${entry.name}：${message}`);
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
  return merged;
}
