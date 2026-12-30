import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  SearchFileMatch,
  SearchFilesOptions,
  SearchFilesResult,
} from "@runfold/agent-runtime";
import { requireWorkspaceRoot, resolveWorkspacePath } from "./workspace-root";

const SEARCH_IGNORED_DIRS = new Set(["node_modules", ".git"]);
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_FILES_SCANNED = 20000;
const MAX_SEARCH_LINE_CHARS = 240;
/** 长行匹配命中时，匹配点之前保留的上下文长度（其余预算留给匹配点之后） */
const MATCH_CONTEXT_LEAD_CHARS = 60;
const DEFAULT_SEARCH_MAX_RESULTS = 100;
const MAX_SEARCH_MAX_RESULTS = 500;

function escapeRegExpChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** 把常见 glob 语法（*、?、**、{a,b}）转换为正则源码 */
function globToRegExpSource(glob: string): string {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      continue;
    }
    if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close > i + 1) {
        const parts = glob
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        if (parts.length > 1) {
          source += `(?:${parts.map(globToRegExpSource).join("|")})`;
          i = close;
          continue;
        }
      }
    }
    source += escapeRegExpChar(ch);
  }
  return source;
}

/** 截取包含匹配点的行片段：匹配位置很靠后时也能在返回文本中看到匹配内容 */
export function snippetAroundMatch(line: string, matchIndex: number): string {
  if (line.length <= MAX_SEARCH_LINE_CHARS) {
    return line.trimEnd();
  }
  let start = Math.max(0, matchIndex - MATCH_CONTEXT_LEAD_CHARS);
  if (start + MAX_SEARCH_LINE_CHARS > line.length) {
    start = Math.max(0, line.length - MAX_SEARCH_LINE_CHARS);
  }
  const end = start + MAX_SEARCH_LINE_CHARS;
  return `${start > 0 ? "…" : ""}${line.slice(start, end).trimEnd()}${end < line.length ? "…" : ""}`;
}

/** 编译 glob：含 / 时匹配完整相对路径，不含 / 时匹配任意层级的文件名 */
function compileGlob(glob: string): RegExp {
  const raw = glob
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!raw) {
    throw new Error("glob 不能为空");
  }
  const body = globToRegExpSource(raw);
  const source = raw.includes("/") ? body : `(?:.*/)?${body}`;
  const flags = process.platform === "win32" ? "i" : "";
  try {
    return new RegExp(`^${source}$`, flags);
  } catch {
    throw new Error(`无效的 glob：${glob}`);
  }
}

export async function searchWorkspaceFiles(
  workspaceRoot: string,
  options: SearchFilesOptions,
): Promise<SearchFilesResult> {
  const root = requireWorkspaceRoot(workspaceRoot);
  const startPath = options.path?.trim() ? resolveWorkspacePath(workspaceRoot, options.path) : root;
  const pattern = options.pattern && options.pattern.length > 0 ? options.pattern : undefined;
  const matcher = pattern ? new RegExp(pattern, options.caseSensitive ? "" : "i") : undefined;
  const globMatcher = options.glob?.trim() ? compileGlob(options.glob) : undefined;
  const requestedMax = options.maxResults ?? DEFAULT_SEARCH_MAX_RESULTS;
  const maxResults = Math.min(
    MAX_SEARCH_MAX_RESULTS,
    Math.max(
      1,
      Math.floor(Number.isFinite(requestedMax) ? requestedMax : DEFAULT_SEARCH_MAX_RESULTS),
    ),
  );

  const files: string[] = [];
  const matches: SearchFileMatch[] = [];
  let scanned = 0;
  let truncated = false;

  const collectFile = async (absolute: string): Promise<void> => {
    const relativePath = path.relative(root, absolute).split(path.sep).join("/");
    if (globMatcher && !globMatcher.test(relativePath)) {
      return;
    }
    if (!matcher) {
      if (files.length >= maxResults) {
        truncated = true;
        return;
      }
      files.push(relativePath);
      return;
    }
    let size: number;
    try {
      size = (await fs.stat(absolute)).size;
    } catch {
      return;
    }
    if (size > MAX_SEARCH_FILE_BYTES) {
      return;
    }
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(absolute);
    } catch {
      return;
    }
    if (buffer.subarray(0, 8192).includes(0)) {
      return;
    }
    const lines = buffer.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const match = matcher.exec(line);
      if (!match) {
        continue;
      }
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
      matches.push({ path: relativePath, line: i + 1, text: snippetAroundMatch(line, match.index) });
    }
  };

  const walkDir = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) {
        return;
      }
      // 跳过符号链接，避免循环或越出工作区
      if (entry.isSymbolicLink()) {
        continue;
      }
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SEARCH_IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        await walkDir(absolute);
      } else if (entry.isFile()) {
        if (scanned >= MAX_SEARCH_FILES_SCANNED) {
          truncated = true;
          return;
        }
        scanned += 1;
        await collectFile(absolute);
      }
    }
  };

  let startStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    startStat = await fs.stat(startPath);
  } catch {
    throw new Error(`路径不存在：${options.path ?? ""}`);
  }
  if (startStat.isDirectory()) {
    await walkDir(startPath);
  } else if (startStat.isFile()) {
    scanned += 1;
    await collectFile(startPath);
  } else {
    throw new Error(`无法检索该路径：${options.path ?? ""}`);
  }

  files.sort((a, b) => a.localeCompare(b));
  matches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  return { files, matches, truncated };
}
