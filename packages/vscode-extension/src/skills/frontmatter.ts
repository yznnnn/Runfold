const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ParsedSkill {
  name: string;
  description: string;
  platforms: string[];
  promptHook?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripBom(text: string): string {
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

export function parseSkillMetadata(text: string, dirName: string): ParsedSkill {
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
