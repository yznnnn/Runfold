import * as fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import * as vscode from "vscode";
import {
  applyTextEdit,
  computeLineWindow,
  sliceTextLines,
  type EditFileResult,
  type ReadFileResult,
} from "@runfold/agent-runtime";
import { resolveWorkspacePath } from "./workspace-root";

export { requireWorkspaceRoot, resolveWorkspacePath } from "./workspace-root";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_READ_LINES = 500;
const MAX_NOT_FOUND_ENTRIES = 20;

async function buildFileNotFoundMessage(absolute: string, filePath: string): Promise<string> {
  const parent = path.dirname(absolute);
  try {
    const entries = await fs.readdir(parent);
    const shown = entries.slice(0, MAX_NOT_FOUND_ENTRIES).join(", ");
    const more = entries.length > MAX_NOT_FOUND_ENTRIES ? ` …（共 ${entries.length} 项）` : "";
    return `文件不存在：${filePath}。父目录下现有条目：${shown}${more}。请根据实际文件名修正路径（也可先用 search_files 检索）。`;
  } catch {
    return `文件不存在：${filePath}（父目录也不存在）。请先用 search_files 确认正确目录与文件名，不要臆测路径。`;
  }
}

async function statFileOrThrow(absolute: string, filePath: string): Promise<import("node:fs").Stats> {
  try {
    return await fs.stat(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(await buildFileNotFoundMessage(absolute, filePath));
    }
    throw error;
  }
}

/** 大文件按流式逐行扫描，只保留目标窗口行、统计完整行数，避免整文件进内存 */
async function readLargeFileWindow(
  absolute: string,
  options: { startLine?: number; endLine?: number },
): Promise<ReadFileResult> {
  const stream = createReadStream(absolute, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const rawStart = options.startLine !== undefined ? Math.max(1, Math.floor(options.startLine)) : 1;
  const keepUntil = rawStart + MAX_READ_LINES - 1;
  const collected: string[] = [];
  let lineNumber = 0;

  for await (const line of rl) {
    lineNumber += 1;
    if (lineNumber >= rawStart && lineNumber <= keepUntil) {
      collected.push(lineNumber === 1 ? line.replace(/^\uFEFF/, "") : line);
    }
  }
  const window = computeLineWindow(lineNumber, {
    startLine: options.startLine,
    endLine: options.endLine,
    maxLines: MAX_READ_LINES,
  });
  const isEmpty = window.end < window.start;
  const contentLines = collected.slice(0, isEmpty ? 0 : window.end - window.start + 1);
  return {
    content: contentLines.join("\n"),
    totalLines: lineNumber,
    truncated: window.truncated,
    startLine: isEmpty ? 0 : window.start,
    endLine: isEmpty ? 0 : window.end,
    hasMore: window.hasMore,
    ...(window.hasMore && window.nextStartLine !== undefined
      ? { nextStartLine: window.nextStartLine }
      : {}),
  };
}

export async function readWorkspaceFile(
  workspaceRoot: string,
  filePath: string,
  options?: { startLine?: number; endLine?: number },
): Promise<ReadFileResult> {
  const absolute = resolveWorkspacePath(workspaceRoot, filePath);
  const stat = await statFileOrThrow(absolute, filePath);
  if (stat.isDirectory()) {
    throw new Error(`不能读取目录：${filePath}`);
  }
  if (stat.size > MAX_FILE_BYTES) {
    if (options?.startLine === undefined && options?.endLine === undefined) {
      throw new Error(
        `文件过大（${Math.round(stat.size / 1024)} KB），无法整文件读取；请指定 startLine / endLine 分段读取（如 startLine: 1, endLine: 500）。`,
      );
    }
    return readLargeFileWindow(absolute, options);
  }

  const raw = await fs.readFile(absolute, "utf8");
  if (raw.includes("\u0000")) {
    throw new Error(`看起来不是文本文件：${filePath}`);
  }
  const slice = sliceTextLines(raw, {
    startLine: options?.startLine,
    endLine: options?.endLine,
    maxLines: MAX_READ_LINES,
  });
  return {
    content: slice.content,
    totalLines: slice.totalLines,
    truncated: slice.truncated,
    startLine: slice.startLine,
    endLine: slice.endLine,
    hasMore: slice.hasMore,
    lineEnding: slice.lineEnding,
    ...(slice.nextStartLine !== undefined ? { nextStartLine: slice.nextStartLine } : {}),
  };
}

export async function writeWorkspaceFile(
  workspaceRoot: string,
  filePath: string,
  content: string,
): Promise<{ path: string; bytes: number; created: boolean }> {
  const absolute = resolveWorkspacePath(workspaceRoot, filePath);
  if (workspaceRoot && absolute === path.resolve(workspaceRoot)) {
    throw new Error("路径不能是工作区根目录");
  }

  let exists = false;
  try {
    const stat = await fs.stat(absolute);
    if (stat.isDirectory()) {
      throw new Error(`目标路径是目录：${filePath}`);
    }
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const uri = vscode.Uri.file(absolute);
  if (exists) {
    const document = await vscode.workspace.openTextDocument(uri);
    const edit = new vscode.WorkspaceEdit();
    const range = new vscode.Range(
      document.positionAt(0),
      document.positionAt(document.getText().length),
    );
    edit.replace(uri, range, content);
    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      throw new Error("应用文件编辑失败");
    }
    if (document.isDirty) {
      await document.save();
    }
  } else {
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
  }

  return {
    path: filePath,
    bytes: Buffer.byteLength(content, "utf8"),
    created: !exists,
  };
}

export async function editWorkspaceFile(
  workspaceRoot: string,
  filePath: string,
  oldText: string,
  newText: string,
): Promise<EditFileResult> {
  const absolute = resolveWorkspacePath(workspaceRoot, filePath);
  const stat = await statFileOrThrow(absolute, filePath);
  if (stat.isDirectory()) {
    throw new Error(`目标路径是目录：${filePath}`);
  }

  const uri = vscode.Uri.file(absolute);
  const document = await vscode.workspace.openTextDocument(uri);
  const content = document.getText();
  const outcome = applyTextEdit(content, oldText, newText, filePath);
  if (!outcome.ok) {
    throw new Error(outcome.message);
  }

  const range = new vscode.Range(
    document.positionAt(outcome.start),
    document.positionAt(outcome.end),
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(uri, range, outcome.replacement);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    throw new Error("应用文件编辑失败");
  }
  if (document.isDirty) {
    await document.save();
  }

  return {
    path: filePath,
    replaced: 1,
    startLine: outcome.startLine,
    endLine: outcome.endLine,
    lineEnding: outcome.lineEnding,
    preview: outcome.preview,
  };
}
